import pytz
from database import SessionLocal, Reminder, User
from datetime import datetime, timedelta
from notification import send_notification

IST = pytz.timezone('Asia/Kolkata')

# ─── Reminder types ──────────────────────────────────────────────────────────
# These MUST stay in sync with the TYPE list in agent/prompts.py and the
# .card[data-type=...] / .tag-* rules in frontend/css/cards.css. They had
# drifted: prompts.py offered "dues" and "office", which existed in neither
# table here, so every rent/EMI/standup reminder silently fell back to the
# "personal" pushpin and a 5-minute pre-alert. Meanwhile "casual" lived only
# here — nothing could produce it anymore. Fixed in all three places.

# Pre-alert fallback for reminders created before dynamic timing existed
FALLBACK_PRE_ALERT = {
    "important": 20,
    "health":    5,
    "routine":   10,
    "personal":  5,
    "dues":      30,   # money deadlines want real lead time
    "office":    10,
}

# Emoji + generic fallback action label per type (used only if the agent
# didn't set a custom action_label)
_TYPE_META = {
    "important": {"emoji": "❗", "action": "done", "label": "Done ✓"},
    "health":    {"emoji": "💊", "action": "done", "label": "Done ✓"},
    "routine":   {"emoji": "🔁", "action": "done", "label": "Done ✓"},
    "personal":  {"emoji": "📌", "action": "done", "label": "Done ✓"},
    "dues":      {"emoji": "💸", "action": "done", "label": "Paid ✓"},
    "office":    {"emoji": "💼", "action": "done", "label": "Done ✓"},
}
_DEFAULT_TYPE = "personal"

# How long after a reminder's real end we wait before calling it missed.
# Applied on top of the task's own duration, so a 3-hour exam isn't declared
# missed while the user is still sitting in it.
MISSED_GRACE_MINUTES = 60

# Minimum gap between a follow-up firing and the missed notification, so the
# two can't land back to back ("did you do it?" → "MISSED" a minute later).
FOLLOW_UP_TO_MISSED_GAP_MINUTES = 30

def get_action_config(reminder):
    custom = getattr(reminder, "action_label", None)
    meta = _TYPE_META.get(reminder.type, _TYPE_META[_DEFAULT_TYPE])
    label = custom if custom else meta["label"]
    return meta["action"], label

# ─── Notification content — generic, works for any type ──────────────────────
def build_notification(reminder, is_pre_alert=False, vibration_enabled=True):
    title = reminder.title
    time_str = reminder.datetime.strftime("%I:%M %p")
    location_str = f" · {reminder.location}" if reminder.location else ""
    action, action_label = get_action_config(reminder)
    meta = _TYPE_META.get(reminder.type, _TYPE_META[_DEFAULT_TYPE])
    persistent = reminder.type == "health"

    if is_pre_alert:
        minutes = int(reminder.pre_alert_minutes) if reminder.pre_alert_minutes else FALLBACK_PRE_ALERT.get(reminder.type, 0)
        return {
            "title": f"{meta['emoji']} {title} in {minutes} min",
            "body": f"Coming up at {time_str}{location_str}",
            "action": action,
            "action_label": action_label,
            "persistent": persistent,
            "sound": vibration_enabled
        }
    else:
        return {
            "title": f"{meta['emoji']} {title}",
            "body": f"Now · {time_str}{location_str}" if reminder.location else time_str,
            "action": action,
            "action_label": action_label,
            "persistent": persistent,
            "sound": vibration_enabled
        }


def _parse_minutes(value, default=0):
    """Safe int parse for the string-typed *_minutes columns. Never trust
    plain truthiness on these — '0' is a non-empty string and is truthy,
    which previously caused a real bug (see check_reminders section 3)."""
    if value in (None, ""):
        return default
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def _missed_threshold(reminder):
    """When a reminder stops being 'running late' and becomes 'missed'.

    Was a flat `datetime + 60 min` for everything, which meant a 3-hour exam
    got a MISSED push an hour into it — while the user was still in the exam
    hall, having done exactly the thing they were reminded to do. The
    reminder's real end is what matters, so the grace period is counted from
    datetime + duration, not from datetime.

    Second half of the fix: if a follow-up is configured, the missed check
    must sit a clear gap AFTER it. Otherwise a task with a 90-minute
    follow-up would get "did you do it?" at +90 and "MISSED" at... also
    roughly +90, since the old threshold ignored follow-up entirely.
    """
    duration = _parse_minutes(getattr(reminder, "duration_minutes", None), default=0)
    threshold = reminder.datetime + timedelta(minutes=duration + MISSED_GRACE_MINUTES)

    fu_minutes = _parse_minutes(getattr(reminder, "follow_up_minutes", None), default=0)
    if fu_minutes > 0:
        after_follow_up = reminder.datetime + timedelta(
            minutes=fu_minutes + FOLLOW_UP_TO_MISSED_GAP_MINUTES
        )
        threshold = max(threshold, after_follow_up)

    return threshold


def check_reminders():
    db = SessionLocal()
    try:
        now = datetime.now(IST).replace(tzinfo=None)
        window_start = now - timedelta(seconds=30)
        window_end = now + timedelta(seconds=30)

        pre_alerted_count = 0
        notified_count = 0

        # Cached per this run — several reminders can belong to the same user
        # in one tick, no need to re-query their preference each time.
        _vibration_cache = {}
        def get_vibration_pref(user_id):
            if user_id not in _vibration_cache:
                u = db.query(User).filter(User.id == user_id).first()
                _vibration_cache[user_id] = u.vibration_enabled if (u and u.vibration_enabled is not None) else True
            return _vibration_cache[user_id]

        # ── 1. Check pre-alerts (dynamic per-reminder) ──────────────────────
        # fetch all unnotified, un-pre-alerted reminders with a datetime set
        candidates = db.query(Reminder).filter(
            Reminder.done == False,
            Reminder.notified == False,
            Reminder.pre_alerted == False,
            Reminder.datetime != None
        ).all()

        for reminder in candidates:
            # Stored value wins; fall back to the type default only when
            # nothing was stored at all. An explicitly stored "0" means "no
            # pre-alert wanted" and must NOT fall through to the type
            # default — that's the same falsy-zero trap fixed elsewhere.
            stored = getattr(reminder, 'pre_alert_minutes', None)
            if stored in (None, ""):
                minutes = FALLBACK_PRE_ALERT.get(reminder.type, 0)
            else:
                minutes = _parse_minutes(stored, default=0)

            if minutes == 0:
                continue

            pre_alert_window_start = window_start + timedelta(minutes=minutes)
            pre_alert_window_end   = window_end   + timedelta(minutes=minutes)

            if not (pre_alert_window_start <= reminder.datetime <= pre_alert_window_end):
                continue

            notif = build_notification(reminder, is_pre_alert=True, vibration_enabled=get_vibration_pref(reminder.user_id))
            result = send_notification(
                notif["title"],
                notif["body"],
                notif["persistent"],
                action=notif["action"],
                action_label=notif["action_label"],
                reminder_id=reminder.id,
                is_pre_alert=True,
                vibrate=notif["sound"],
                user_id=reminder.user_id
            )
            if result.get("status") == "sent":
                reminder.pre_alerted = True
                pre_alerted_count += 1

        # ── 2. Check on-time notifications — catch overdue too ───────────────
        due = db.query(Reminder).filter(
            Reminder.done == False,
            Reminder.notified == False,
            Reminder.datetime <= window_end
        ).all()

        for reminder in due:
            notif = build_notification(reminder, is_pre_alert=False, vibration_enabled=get_vibration_pref(reminder.user_id))
            result = send_notification(
                notif["title"],
                notif["body"],
                notif["persistent"],
                action=notif["action"],
                action_label=notif["action_label"],
                reminder_id=reminder.id,
                vibrate=notif["sound"],
                user_id=reminder.user_id
            )

            if result.get("status") == "sent":
                reminder.notified = True
                notified_count += 1

                # handle recurring
                if reminder.repeat == "daily":
                    reminder.datetime = reminder.datetime + timedelta(days=1)
                    reminder.notified = False
                    reminder.pre_alerted = False
                elif reminder.repeat == "weekly":
                    reminder.datetime = reminder.datetime + timedelta(weeks=1)
                    reminder.notified = False
                    reminder.pre_alerted = False

        # ── 3. Check missed ───────────────────────────────────────
        # A reminder is "missed" when it fired, the user never actioned it,
        # and enough time has passed that they clearly aren't going to.
        #
        # THREE FIXES over the previous version:
        #
        # (a) The flat 60-minute threshold ignored how long the task takes.
        #     A 3-hour exam was declared missed an hour in. Now handled by
        #     _missed_threshold() above, which counts from the task's real
        #     end and also stays clear of the follow-up.
        #
        # (b) missed=True was set BEFORE checking whether the push actually
        #     went out. If the user had no live subscription, or the push
        #     service was down, the reminder was permanently marked missed
        #     and the missed notification was never retried — the one
        #     notification most worth retrying, silently dropped. Now it's
        #     only marked once delivery is confirmed, exactly like sections
        #     1, 2 and 4 already did, so an undelivered one is picked up on
        #     a later tick instead.
        #
        # (c) A recurring reminder that has already rolled forward to its
        #     next occurrence can't be judged against its NEW datetime —
        #     that's in the future. Section 2 resets notified=False when it
        #     rolls one forward, so the filter below already excludes them;
        #     the explicit repeat check makes that guarantee local instead
        #     of depending on a reset three sections away.
        missed_count = 0
        missed_candidates = db.query(Reminder).filter(
            Reminder.done == False,
            Reminder.missed == False,
            Reminder.notified == True,
            Reminder.datetime != None
        ).all()

        for reminder in missed_candidates:
            if reminder.repeat in ("daily", "weekly"):
                continue

            # Let a pending follow-up go first — it's the gentler nudge, and
            # _missed_threshold already spaces the missed one behind it.
            # follow_up_minutes is a string column, so "0" (a valid "no
            # follow-up wanted") must be parsed, not truth-tested.
            fu_minutes = _parse_minutes(reminder.follow_up_minutes, default=0)
            if fu_minutes > 0 and not reminder.follow_up_sent:
                continue

            if now < _missed_threshold(reminder):
                continue

            # Re-fire as a missed notification. "I'll do it" re-schedules the
            # reminder (see /reminders/{id}/acknowledge-missed) rather than
            # marking it done — there's deliberately no "done" button here.
            original_time = reminder.datetime.strftime("%I:%M %p").lstrip("0")
            result = send_notification(
                f"Missed: {reminder.title}",
                f"Was due at {original_time}",
                persistent=True,
                action="will_do",
                action_label="I'll do it ⏳",
                reminder_id=reminder.id,
                is_pre_alert=False,
                vibrate=get_vibration_pref(reminder.user_id),
                user_id=reminder.user_id
            )

            # Only now. An undelivered missed notification stays unmarked so
            # the next tick tries again.
            if result.get("status") == "sent":
                reminder.missed = True
                missed_count += 1

        # ── 4. Check follow-ups ───────────────────────────────────────────────
        followup_count = 0
        followup_candidates = db.query(Reminder).filter(
            Reminder.done == False,
            Reminder.notified == True,
            Reminder.follow_up_sent == False,
            Reminder.datetime != None
        ).all()

        for reminder in followup_candidates:
            # Same safe parse as everywhere else — the bare try/except here
            # used to swallow a malformed value as "skip", which is fine, but
            # it also treated None differently from "" for no reason.
            fu_minutes = _parse_minutes(reminder.follow_up_minutes, default=0)
            if fu_minutes <= 0:
                continue

            followup_time = reminder.datetime + timedelta(minutes=fu_minutes)
            if not (window_start <= followup_time <= window_end):
                continue

            from notification import build_followup_notification
            notif = build_followup_notification(reminder, vibration_enabled=get_vibration_pref(reminder.user_id))
            result = send_notification(
                notif["title"],
                notif["body"],
                notif["persistent"],
                action=notif["action"],
                action_label=notif["action_label"],
                reminder_id=reminder.id,
                is_pre_alert=False,
                vibrate=notif["sound"],
                user_id=reminder.user_id
            )
            if result.get("status") == "sent":
                reminder.follow_up_sent = True
                followup_count += 1

        db.commit()
        print(
            f"[{now.strftime('%H:%M:%S')}] checked — "
            f"{pre_alerted_count} pre-alerts, {notified_count} fired, "
            f"{followup_count} follow-ups, {missed_count} missed"
        )

    finally:
        db.close()
