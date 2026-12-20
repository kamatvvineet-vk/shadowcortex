// Shareable replay: reduce the open trace with shareTrace, show the user everything the file will contain, then put
// the result into the single-file template (dist/web/replay.html) and download it. Nothing is uploaded.
import {shareTrace, type ShareOptions, type Shared, type Trace} from '../core/index.ts';
import {$, esc} from './util.ts';

export interface ReplayPayload { trace: Trace; brain: boolean; speed: number }

const SLOT = '<script type="application/json" id="replay-data">null</script>';

/** Puts the payload into the template's data slot. `<` is escaped so no name can close the script element. */
export function fillTemplate(template: string, payload: ReplayPayload): string {
  const at = template.indexOf(SLOT);
  if (at < 0 || template.indexOf(SLOT, at + 1) >= 0) throw new Error('replay template must contain the data slot exactly once');
  const json = JSON.stringify(payload).replace(/</g, '\\u003c');
  return template.replace(SLOT, () => `<script type="application/json" id="replay-data">${json}</script>`);
}

/** The payload embedded in this page, or null when this is the normal viewer. */
export function readPayload(): ReplayPayload | null {
  const el = document.getElementById('replay-data');
  if (!el) return null;
  const p = JSON.parse(el.textContent || 'null') as ReplayPayload | null;
  return p && p.trace ? p : null;
}

export interface ExportRequest {
  /** A copy of the trace as it is now. */
  trace: Trace;
  /** Opt-ins start on for the simulator, whose names are invented. */
  sim: boolean;
  brain: boolean;
  speed: number;
}

const LABEL: Record<keyof Shared['names'], string> = {agents: 'Agents and roles', tools: 'Tools and models', projects: 'Projects and apps', files: 'Files', tasks: 'Task labels'};

function download(text: string, name: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], {type: 'text/html'}));
  a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/** Opens the review dialog. */
export function openExportDialog(req: ExportRequest): void {
  const dlg = $<HTMLDialogElement>('#exportDlg'), msg = $('#expMsg'), box = (id: string) => $<HTMLInputElement>(id);
  for (const id of ['#expFiles', '#expProjects', '#expTasks']) box(id).checked = req.sim;
  msg.textContent = '';
  const opts = (): ShareOptions => ({files: box('#expFiles').checked, projects: box('#expProjects').checked, tasks: box('#expTasks').checked});
  const render = () => {
    const names = shareTrace(req.trace, opts()).names;
    $('#expNames').innerHTML = (Object.keys(LABEL) as (keyof Shared['names'])[]).map(k => names[k].length
      ? `<div class="expGroup"><b>${LABEL[k]}</b> <span class="muted">(${names[k].length})</span><div class="expList">${names[k].slice(0, 200).map(n => `<code>${esc(n)}</code>`).join(' ')}${names[k].length > 200 ? ` <span class="muted">and ${names[k].length - 200} more</span>` : ''}</div></div>` : '').join('');
  };
  for (const id of ['#expFiles', '#expProjects', '#expTasks']) box(id).onchange = render;
  $('#expCancel').onclick = () => dlg.close();
  $<HTMLButtonElement>('#expSave').onclick = async () => {
    msg.textContent = '';
    try {
      const res = await fetch('./replay.html');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const out = fillTemplate(await res.text(), {trace: shareTrace(req.trace, opts()).trace, brain: req.brain, speed: req.speed});
      download(out, 'shadowcortex-replay.html'); dlg.close();
    } catch (e) { msg.textContent = `Could not save: the replay template was not available from this server (${(e as Error).message}). Nothing was saved. Run npm run build and restart.`; }
  };
  render(); dlg.showModal();
}
