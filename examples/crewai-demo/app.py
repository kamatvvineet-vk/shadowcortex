"""A small CrewAI app (hierarchical process), instrumented with OpenTelemetry, for testing agent-shadow.

A manager agent delegates to a researcher, a coder and a reviewer, all on Claude Haiku. Tools are in-memory fakes
(note lookup, an in-memory "file" store, a rule-based test runner), so the agents can't touch your files, the network
or a shell. CrewAI's own anonymous telemetry is switched off: traces go only to agent-shadow's local receiver.

    uv run --python 3.12 --with-requirements requirements.txt app.py [--tasks 2] [--flaky]
"""
from __future__ import annotations

import argparse
import os
import sys
from pathlib import Path

os.environ["CREWAI_DISABLE_TELEMETRY"] = "true"  # before importing crewai: no usage data to CrewAI's servers
os.environ["CREWAI_TRACING_ENABLED"] = "false"

from dotenv import load_dotenv

HERE = Path(__file__).resolve().parent
load_dotenv(HERE.parent / ".env")  # ANTHROPIC_API_KEY lives only in examples/.env (untracked, shared by the demos)
if not os.environ.get("ANTHROPIC_API_KEY"):
    sys.exit("ANTHROPIC_API_KEY is not set. Copy examples/.env.example to examples/.env and paste your key there.")

ap = argparse.ArgumentParser()
ap.add_argument("--tasks", type=int, default=2)
ap.add_argument("--flaky", action="store_true", help="run_tests crashes on its first 3 calls per file, then works")
ARGS = ap.parse_args()
SERVICE = "crewai-demo" + ("-flaky" if ARGS.flaky else "")

# ---------- tracing: local receiver only ----------
from openinference.instrumentation.crewai import CrewAIInstrumentor
from openinference.instrumentation.anthropic import AnthropicInstrumentor
from opentelemetry import trace
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor

ENDPOINT = os.environ.get("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "http://127.0.0.1:4777/v1/traces")
provider = TracerProvider(resource=Resource.create({"service.name": SERVICE}))
provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter(endpoint=ENDPOINT)))
trace.set_tracer_provider(provider)
CrewAIInstrumentor().instrument(tracer_provider=provider)
AnthropicInstrumentor().instrument(tracer_provider=provider)  # model calls nested inside the agents' spans

# ---------- the app ----------
from crewai import LLM, Agent, Crew, Process, Task
from crewai.tools import tool

llm = LLM(model="anthropic/" + os.environ.get("MODEL", "claude-haiku-5-5"), max_tokens=1024)  # small cap: a test

NOTES = {
    "rate limit": "Our API allows 100 requests per minute per key; clients should back off on HTTP 429.",
    "deploy": "Deploy checklist: run tests, bump version, tag release, deploy to staging, then production.",
    "math": "The math utils module should expose add(a, b) and mul(a, b), both returning numbers.",
}
FILES: dict[str, str] = {}
CRASHES: dict[str, int] = {}


@tool("search_notes")
def search_notes(query: str) -> str:
    """Search the team's internal notes. Returns the matching note, or 'no match'."""
    q = query.lower()
    return "\n".join(t for k, t in NOTES.items() if any(w in q for w in k.split())) or "no match"


@tool("write_code")
def write_code(filename: str, code: str) -> str:
    """Save code to a file in the project (in-memory store)."""
    FILES[filename] = code
    return f"saved {filename} ({len(code)} chars)"


@tool("run_tests")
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


def crew_for(task_text: str) -> Crew:
    researcher = Agent(role="researcher", goal="Find the relevant facts in the team notes", backstory="You know the team's notes well.",
                       tools=[search_notes], llm=llm, allow_delegation=False, max_iter=6)
    coder = Agent(role="coder", goal="Write the requested code and make its tests pass", backstory="You write short, correct Python.",
                  tools=[write_code, run_tests], llm=llm, allow_delegation=False, max_iter=8)
    reviewer = Agent(role="reviewer", goal="Review finished work and say whether it is done", backstory="You review code briefly.",
                     llm=llm, allow_delegation=False, max_iter=3)
    task = Task(description=task_text, expected_output="A one-paragraph summary of what was done and whether the tests pass.")
    return Crew(agents=[researcher, coder, reviewer], tasks=[task], process=Process.hierarchical, manager_llm=llm, verbose=False)


TASKS = [
    "Check our notes for what the math utils module needs, then write math_utils.py with those functions and make the tests pass.",
    "Find our API rate limit in the notes and write rate_limit.py with a helper that sleeps when it receives HTTP 429. Make the tests pass.",
    "Write strings.py with a slugify(text) function and make the tests pass, then have it reviewed.",
]

if __name__ == "__main__":
    print(f"app: {SERVICE}")
    try:
        for i, text in enumerate(TASKS[: ARGS.tasks], 1):
            print(f"[{i}/{ARGS.tasks}] {text}")
            crew_for(text).kickoff()
            print(f"      done; files: {sorted(FILES)}")
    finally:
        provider.shutdown()  # flush remaining spans to the receiver
