"""
agent package — pipeline: input → unified reasoning/acting loop → tools →
memory (conversation history + DB).

There is no router/prompt-selection step anymore. The old keyword intent
classifier (router.py) was removed: nothing had imported classify_intent
since orchestrator.py moved to a single unified AGENT_PROMPT, so it was
dead code that still described the architecture inaccurately. "Intent" is
now derived after the fact from the action the model actually took — see
_infer_session_intent in orchestrator.py.

main.py does `from agent import run_agent` — this file makes that keep
working exactly as before, so no other file needs to change.
"""

from .orchestrator import run_agent

__all__ = ["run_agent"]
