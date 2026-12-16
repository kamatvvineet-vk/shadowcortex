# CrewAI demo (real traces for agent-shadow)

A hierarchical crew: a manager delegates to a researcher, a coder and a reviewer, on Claude Haiku. Instrumented with
OpenInference. CrewAI's anonymous telemetry is switched off, so traces go only to agent-shadow's local receiver.
Tools are in-memory fakes.

```sh
cp ../.env.example ../.env && open -e ../.env      # once: paste your ANTHROPIC_API_KEY (shared by all demos)
uv run --python 3.12 --with-requirements requirements.txt app.py --tasks 2 [--flaky]
```

Model calls are traced by OpenInference's Anthropic instrumentor. `crewai[anthropic]` installs `anthropic 0.73`, and
current instrumentor releases need `anthropic >= 1.8` (they skip instrumenting with a warning), so `requirements.txt`
pins a compatible instrumentor (`0.1.2x`, which also needs `wrapt < 2`).
