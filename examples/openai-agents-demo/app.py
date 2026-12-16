"""A small OpenAI Agents SDK app (manager pattern), instrumented with OpenTelemetry, for testing agent-shadow.

An orchestrator calls three agents as tools: a researcher, a coder and a reviewer, all on Claude Haiku through the
SDK's LiteLLM extension. Tools are in-memory fakes (note lookup, an in-memory "file" store, a rule-based test runner),
so the agents can't touch your files, the network or a shell.

The SDK exports traces to OpenAI's servers by default. This app replaces that exporter: traces go only to
agent-shadow's local receiver.

    uv run --python 3.12 --with-requirements requirements.txt app.py [--tasks 3] [--flaky]
"""
from __future__ import annotations

import argparse
import asyncio
import os
import sys
from pathlib import Path

from dotenv import load_dotenv

HERE = Path(__file__).resolve().parent
load_dotenv(HERE.parent / ".env")  # ANTHROPIC_API_KEY lives only in examples/.env (untracked, shared by the demos)
if not os.environ.get("ANTHROPIC_API_KEY"):
    sys.exit("ANTHROPIC_API_KEY is not set. Copy examples/.env.example to examples/.env and paste your key there.")

ap = argparse.ArgumentParser()
ap.add_argument("--tasks", type=int, default=3)
ap.add_argument("--flaky", action="store_true", help="run_tests crashes on its first 3 calls per file, then works")
ARGS = ap.parse_args()
SERVICE = "openai-agents-demo" + ("-flaky" if ARGS.flaky else "")

# ---------- tracing: local receiver only ----------
from agents import set_trace_processors
from openinference.instrumentation.openai_agents._processor import OpenInferenceTracingProcessor
from opentelemetry import trace
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor

ENDPOINT = os.environ.get("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "http://127.0.0.1:4777/v1/traces")
provider = TracerProvider(resource=Resource.create({"service.name": SERVICE}))
provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter(endpoint=ENDPOINT)))
trace.set_tracer_provider(provider)
# replaces every trace processor, including the SDK's default exporter to OpenAI
set_trace_processors([OpenInferenceTracingProcessor(provider.get_tracer("openai-agents-demo"))])

# ---------- the app ----------
from agents import Agent, ModelSettings, Runner, function_tool
from agents.extensions.models.litellm_model import LitellmModel

MODEL = LitellmModel(model="anthropic/" + os.environ.get("MODEL", "claude-haiku-5-5"), api_key=os.environ["ANTHROPIC_API_KEY"])
SETTINGS = ModelSettings(max_tokens=1024)  # small cap: this is a test, keep each call cheap

NOTES = {
    "rate limit": "Our API allows 100 requests per minute per key; clients should back off on HTTP 429.",
    "deploy": "Deploy checklist: run tests, bump version, tag release, deploy to staging, then production.",
    "math": "The math utils module should expose add(a, b) and mul(a, b), both returning numbers.",
}
FILES: dict[str, str] = {}
CRASHES: dict[str, int] = {}


@function_tool
def search_notes(query: str) -> str:
    """Search the team's internal notes. Returns the matching note, or 'no match'."""
    q = query.lower()
    return "\n".join(t for k, t in NOTES.items() if any(w in q for w in k.split())) or "no match"


@function_tool
def write_code(filename: str, code: str) -> str:
    """Save code to a file in the project (in-memory store)."""
    FILES[filename] = code
    return f"saved {filename} ({len(code)} chars)"


@function_tool
def run_tests(filename: str) -> str:
    """Run the unit tests for a file. Fails if the file is missing, has a TODO, or never returns a value."""
    if ARGS.flaky and CRASHES.get(filename, 0) < 3:  # a flaky runner: fails before running anything, then recovers
        CRASHES[filename] = CRASHES.get(filename, 0) + 1
        raise RuntimeError("test runner crashed (worker exit 137) before running any test")
    code = FILES.get(filename)
    if code is None:
        raise ValueError(f"no such file: {filename}")
    if "TODO" in code or "return" not in code:
        raise AssertionError(f"tests failed for {filename}: functions must return a value and have no TODOs")
    return f"all tests passed for {filename}"


def agent(name: str, instructions: str, tools: list) -> Agent:
    return Agent(name=name, instructions=instructions, tools=tools, model=MODEL, model_settings=SETTINGS)


researcher = agent("researcher", "You are a researcher. Look things up in the team notes and report the relevant facts briefly.", [search_notes])
coder = agent("coder", "You are a coder. Write the requested code with write_code, then run_tests on it. Fix and retry if the tests fail. Keep code short.", [write_code, run_tests])
reviewer = agent("reviewer", "You are a code reviewer. Review the work you are given in two or three sentences and say whether it is done.", [])
orchestrator = agent("orchestrator",
    "You coordinate three specialists, available as tools: research (team notes), code (writes and tests code) and review. "
    "Use them as needed to complete the task, then give a one-paragraph summary.",
    [researcher.as_tool("research", "Look something up in the team notes."),
     coder.as_tool("code", "Write code to a file and make its tests pass. Describe exactly what to write."),
     reviewer.as_tool("review", "Review finished work and say whether it is done.")])

TASKS = [
    "Check our notes for what the math utils module needs, then write math_utils.py with those functions and make the tests pass.",
    "Find our API rate limit in the notes and write rate_limit.py with a helper that sleeps when it receives HTTP 429. Make the tests pass.",
    "Write strings.py with a slugify(text) function and make the tests pass, then have it reviewed.",
]


async def main():
    print(f"app: {SERVICE}")
    for i, task in enumerate(TASKS[: ARGS.tasks], 1):
        print(f"[{i}/{ARGS.tasks}] {task}")
        result = await Runner.run(orchestrator, task, max_turns=20)
        print(f"      done ({len(result.new_items)} steps); files: {sorted(FILES)}")


if __name__ == "__main__":
    try:
        asyncio.run(main())
    finally:
        provider.shutdown()  # flush remaining spans to the receiver
