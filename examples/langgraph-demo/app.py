"""A small LangGraph multi-agent app, instrumented with OpenTelemetry, for testing shadowcortex on real traces.

A supervisor routes each task between three workers (researcher, coder, reviewer), all on Claude Haiku.
The tools are fakes that run in memory (note lookup, an in-memory "file" store, a rule-based test runner),
so the agents can't touch your files, the network or a shell. Traces go to shadowcortex's OTLP receiver.

    uv run --python 3.12 --with-requirements requirements.txt app.py [--tasks 3]

Options for producing realistic traces to monitor:
    --flaky     run_tests crashes on its first 3 calls per file, like a flaky CI runner, then works
    --coding    run only the coding tasks
Flaky runs are reported under their own app name, so the Runs page shows them next to normal runs.
"""
from __future__ import annotations

import argparse
import asyncio
import os
import sys
from pathlib import Path
from typing import Literal

from dotenv import load_dotenv

HERE = Path(__file__).resolve().parent
load_dotenv(HERE.parent / ".env")  # ANTHROPIC_API_KEY lives only in examples/.env (untracked, shared by the demos)
if not os.environ.get("ANTHROPIC_API_KEY"):
    sys.exit("ANTHROPIC_API_KEY is not set. Copy examples/.env.example to examples/.env and paste your key there.")

ap = argparse.ArgumentParser()
ap.add_argument("--tasks", type=int, default=3, help="how many tasks to run (each is one trace)")
ap.add_argument("--flaky", action="store_true", help="run_tests crashes on its first 3 calls per file")
ap.add_argument("--coding", action="store_true", help="only the coding tasks")
ARGS = ap.parse_args()
SERVICE = "langgraph-demo" + ("-flaky" if ARGS.flaky else "")

# ---------- tracing: must be set up before LangChain objects are created ----------
from openinference.instrumentation.langchain import LangChainInstrumentor
from opentelemetry import trace
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor

ENDPOINT = os.environ.get("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "http://127.0.0.1:4777/v1/traces")
provider = TracerProvider(resource=Resource.create({"service.name": SERVICE}))
provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter(endpoint=ENDPOINT)))  # protobuf over HTTP
trace.set_tracer_provider(provider)
LangChainInstrumentor().instrument(tracer_provider=provider)

# ---------- the app ----------
from langchain.agents import create_agent
from langchain.agents.middleware import ToolErrorMiddleware
from langchain_anthropic import ChatAnthropic
from langchain_core.messages import HumanMessage
from langchain_core.tools import tool
from langgraph.graph import END, START, MessagesState, StateGraph

MODEL = os.environ.get("MODEL", "claude-haiku-5-5")
llm = ChatAnthropic(model=MODEL, max_tokens=1024)  # small cap: this is a test, keep each call cheap

NOTES = {
    "rate limit": "Our API allows 100 requests per minute per key; clients should back off on HTTP 429.",
    "deploy": "Deploy checklist: run tests, bump version, tag release, deploy to staging, then production.",
    "math": "The math utils module should expose add(a, b) and mul(a, b), both returning numbers.",
}
FILES: dict[str, str] = {}
CRASHES: dict[str, int] = {}


@tool
def search_notes(query: str) -> str:
    """Search the team's internal notes. Returns the matching note, or 'no match'."""
    q = query.lower()
    hits = [text for key, text in NOTES.items() if any(word in q for word in key.split())]
    return "\n".join(hits) or "no match"


@tool
def write_code(filename: str, code: str) -> str:
    """Save code to a file in the project (in-memory store)."""
    FILES[filename] = code
    return f"saved {filename} ({len(code)} chars)"


@tool
def run_tests(filename: str) -> str:
    """Run the unit tests for a file. Fails if the file is missing, has a TODO, or never returns a value."""
    code = FILES.get(filename)
    if ARGS.flaky and CRASHES.get(filename, 0) < 3:  # a flaky runner: fails before running anything, then recovers
        CRASHES[filename] = CRASHES.get(filename, 0) + 1
        raise RuntimeError("test runner crashed (worker exit 137) before running any test")
    if code is None:
        raise ValueError(f"no such file: {filename}")
    if "TODO" in code or "return" not in code:
        raise AssertionError(f"tests failed for {filename}: functions must return a value and have no TODOs")
    return f"all tests passed for {filename}"


CODER_PROMPT = "You are a coder. Write the requested code with write_code, then run_tests on it. Fix and retry if the tests fail. Keep code short."

WORKERS = ("researcher", "coder", "reviewer")
MAX_STEPS = 6


def handoffs(messages) -> list[str]:
    """Workers the supervisor has handed to so far, read from its own handoff messages."""
    return [m.content.split(":")[1].split(",")[0].strip() for m in messages if getattr(m, "name", None) == "supervisor"]


async def supervisor(state: MessagesState) -> dict:
    steps = len(handoffs(state["messages"]))
    if steps >= MAX_STEPS:
        return {"messages": [], "next": "FINISH"}
    # Current Claude models don't accept a conversation ending with an assistant turn (no prefill), and a worker's
    # reply is usually the last message, so every model call here and every handoff ends with a user-role message.
    reply = await llm.ainvoke([
        ("system", "You coordinate three workers: researcher (looks up team notes), coder (writes and tests code), "
                   "reviewer (reviews finished work). Given the task and the progress so far, answer with exactly one "
                   "word: researcher, coder, reviewer, or FINISH when the task is complete and reviewed."),
        *state["messages"],
        HumanMessage("Who should act next? Answer with one word."),
    ])
    word = (reply.content if isinstance(reply.content, str) else " ".join(
        b.get("text", "") for b in reply.content if isinstance(b, dict))).strip().split()
    nxt = word[0].strip(".,").lower() if word else "finish"
    if nxt not in WORKERS:
        return {"messages": [], "next": "FINISH"}
    return {"messages": [HumanMessage(f"Supervisor: {nxt}, please take the next step on the task above.", name="supervisor")], "next": nxt}


class State(MessagesState):
    next: str


def route(state: State) -> Literal["researcher", "coder", "reviewer", "__end__"]:
    return END if state.get("next", "FINISH") == "FINISH" else state["next"]


# Tool failures go back to the model as error results instead of halting the run (LangChain 1.x create_agent doesn't
# catch them by default). The exception still happens inside the tool, so its trace span keeps the error status,
# which is what lets shadowcortex see failures and retry loops. These are our own fake tools: messages are safe to show.
TOOL_ERRORS = ToolErrorMiddleware(on_error=lambda e, _request: f"{type(e).__name__}: {e}")


def build_app():
    researcher = create_agent(llm, [search_notes], name="researcher", middleware=[TOOL_ERRORS],
        system_prompt="You are a researcher. Look things up in the team notes and report the relevant facts briefly.")
    coder = create_agent(llm, [write_code, run_tests], name="coder", middleware=[TOOL_ERRORS], system_prompt=CODER_PROMPT)
    reviewer = create_agent(llm, [], name="reviewer",
        system_prompt="You are a code reviewer. Review the work so far in two or three sentences and say whether it is done.")
    graph = StateGraph(State)
    graph.add_node("supervisor", supervisor)
    for name, agent in (("researcher", researcher), ("coder", coder), ("reviewer", reviewer)):
        graph.add_node(name, agent)
        graph.add_edge(name, "supervisor")
    graph.add_edge(START, "supervisor")
    graph.add_conditional_edges("supervisor", route)
    return graph.compile()


TASKS = [
    "Check our notes for what the math utils module needs, then write math_utils.py with those functions and make the tests pass.",
    "Find our API rate limit in the notes and write rate_limit.py with a helper that sleeps when it receives HTTP 429. Make the tests pass.",
    "Look up the deploy checklist and have it reviewed for anything missing.",
    "Write strings.py with a slugify(text) function and make the tests pass.",
]

CODING = [0, 1, 3]


async def main():
    app = build_app()
    tasks = [TASKS[i] for i in CODING] if ARGS.coding else TASKS
    tasks = tasks[: ARGS.tasks]
    print(f"app: {SERVICE}")
    for i, task in enumerate(tasks, 1):
        print(f"[{i}/{len(tasks)}] {task}")
        result = await app.ainvoke({"messages": [HumanMessage(task)]}, {"recursion_limit": 40})
        print(f"      route: {' -> '.join(handoffs(result['messages'])) or '(none)'}; files: {sorted(FILES)}")


if __name__ == "__main__":
    try:
        asyncio.run(main())
    finally:
        provider.shutdown()  # flush remaining spans to the receiver
