// One call that runs every analyzer over a trace and returns a replayable timeline.
import type {AgentId, AnomalyEvent, Trace, TimelineEvent} from './events.ts';
import {childrenOf, detect, type DetectorOptions} from './detectors.ts';
import {mineHabits, type Habit, type HabitInstance, type HabitOptions} from './habits.ts';

export interface Analysis {
  /** Raw events merged with anomalies, sorted by time. */
  timeline: TimelineEvent[];
  anomalies: AnomalyEvent[];
  habits: Habit[];
  instances: HabitInstance[];
  kids: AgentId[][];
}

export function analyze(trace: Trace, opts: HabitOptions & DetectorOptions = {}): Analysis {
  const anomalies = detect(trace.agents, trace.events, trace.endT, {...trace.detect, ...opts});
  // agents caught in a failure don't contribute habits; duplicate work is still otherwise normal work
  const excluded = new Uint8Array(trace.agents.length);
  for (const a of anomalies) if (a.type !== 'duplicate') for (const n of a.nodes) excluded[n] = 1;
  const {habits, instances} = mineHabits(trace.agents, trace.events, excluded, opts);
  const timeline = (trace.events as TimelineEvent[]).concat(anomalies).sort((a, b) => a.t - b.t);
  return {timeline, anomalies, habits, instances, kids: childrenOf(trace.agents)};
}
