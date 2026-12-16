# LangGraph demo (real traces for shadowcortex)

A supervisor routes tasks between a researcher, a coder and a reviewer (LangGraph, Claude Haiku). It is instrumented
with OpenInference and exports OpenTelemetry traces to shadowcortex's receiver. Tools are in-memory fakes: the agents
cannot touch your files, the network or a shell.

```sh
cp ../.env.example ../.env && open -e ../.env   # paste your ANTHROPIC_API_KEY, save (shared by all demos)
npm start                                 # (repo root) shadowcortex server on :4777
uv run --python 3.12 --with-requirements requirements.txt app.py --tasks 3
```

Open http://127.0.0.1:4777/web/?session=otel to watch. Each task is one trace. With `max_tokens=1024` per call and at
most 6 worker steps per task, a run of 3 tasks uses a small number of Haiku calls (cents at most).
