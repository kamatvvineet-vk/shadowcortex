# OpenAI Agents SDK demo (real traces for shadowcortex)

An orchestrator calls a researcher, a coder and a reviewer as tools (manager pattern), on Claude Haiku via the SDK's
LiteLLM extension. Instrumented with OpenInference. The SDK's default trace export to OpenAI is replaced, so traces
go only to shadowcortex's local receiver. Tools are in-memory fakes.

```sh
cp ../.env.example ../.env && open -e ../.env      # once: paste your ANTHROPIC_API_KEY (shared by all demos)
uv run --python 3.12 --with-requirements requirements.txt app.py --tasks 3 [--flaky]
```
