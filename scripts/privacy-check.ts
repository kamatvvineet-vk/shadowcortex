// Pre-publish privacy check: scans every tracked file and the commit metadata for things that should not go public.
//   node scripts/privacy-check.ts        (or: npm run privacy)
// Looks for: your home path and username, email addresses, session-like UUIDs, temp/scratch paths, secrets/API keys,
// large binaries, and any extra terms listed (one per line) in the untracked file .privacy-terms.
// Emails published on purpose (a contact address) are listed in the tracked file .privacy-public; they are allowed in
// files but still flagged as a commit author, since commits should use a noreply address.
// Nothing personal is hard-coded here; it is all read from this machine at run time. Exit code 1 = findings.
import {execFileSync} from 'node:child_process';
import {existsSync, readFileSync, statSync} from 'node:fs';
import {homedir, userInfo} from 'node:os';

const git = (...a: string[]) => execFileSync('git', a, {encoding: 'utf8'}).trim();
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const user = userInfo().username, home = homedir();
const extra = existsSync('.privacy-terms') ? readFileSync('.privacy-terms', 'utf8').split('\n').map(s => s.trim()).filter(s => s && !s.startsWith('#')) : [];

const lines = (f: string) => existsSync(f) ? readFileSync(f, 'utf8').split('\n').map(s => s.trim()).filter(s => s && !s.startsWith('#')) : [];
const publicContacts = new Set(lines('.privacy-public').map(s => s.toLowerCase()));
const ALLOWED_EMAILS = /noreply@anthropic\.com|@users\.noreply\.github\.com|@example\.(com|org)/i;
/** Obviously fake test ids (repeated digit groups) are fine. */
const fakeUuid = (u: string) => u.split('-').every(g => new Set(g).size === 1) || /^(.)\1{7}-0000/.test(u);

// On CI the home path and username belong to the build machine (e.g. "runner"), so those two checks only run locally.
const local = !process.env.CI;
const checks: {name: string; re: RegExp; ok?: (m: string) => boolean}[] = [
  ...(local ? [{name: 'home path', re: new RegExp(esc(home), 'g')}, {name: 'username', re: new RegExp(`\\b${esc(user)}\\b`, 'gi')}] : []),
  {name: 'email', re: /[\w.+-]+@[\w-]+\.[\w.-]+/g, ok: m => ALLOWED_EMAILS.test(m) || publicContacts.has(m.toLowerCase().replace(/\.+$/, '')) || /\.(ts|js|json|md|html|css)$/.test(m)},
  // the look-behind skips files uploaded to GitHub (e.g. the README video): their public links contain a UUID
  {name: 'session-like id', re: /(?<!github\.com\/user-attachments\/assets\/)\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, ok: fakeUuid},
  {name: 'temp/scratch path', re: /\/private\/tmp\/|\/tmp\/claude|scratchpad\//g},
  {name: 'secret', re: /sk-ant-[\w-]{10,}|\bsk-[A-Za-z0-9]{32,}|ghp_[A-Za-z0-9]{30,}|github_pat_\w{20,}|AKIA[0-9A-Z]{16}|xox[abpr]-[\w-]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY-----/g},
  ...extra.map(t => ({name: `private term "${t}"`, re: new RegExp(esc(t), 'gi')})),
];

type Finding = {where: string; what: string; text: string};
const findings: Finding[] = [];
const SELF = 'scripts/privacy-check.ts'; // its own patterns would match themselves
const files = git('ls-files').split('\n').filter(f => f && f !== SELF);
for (const f of files) {
  if (!existsSync(f)) continue;
  const size = statSync(f).size;
  if (size > 1_000_000) findings.push({where: f, what: 'large file', text: `${(size / 1e6).toFixed(1)} MB`});
  const body = readFileSync(f, 'utf8');
  if (body.includes('\u0000')) continue; // binary
  body.split('\n').forEach((line, i) => {
    for (const c of checks) for (const m of line.matchAll(c.re)) {
      if (c.ok?.(m[0])) continue;
      findings.push({where: `${f}:${i + 1}`, what: c.name, text: line.trim().slice(0, 120)});
    }
  });
}

// commit metadata is published with the code
for (const line of git('log', '--format=%h%x09%an%x09%ae%x09%s').split('\n').filter(Boolean)) {
  const [h, , email, subject] = line.split('\t');
  if (!ALLOWED_EMAILS.test(email)) findings.push({where: `commit ${h}`, what: 'author email', text: `${email} (published with every pushed commit)`});
  for (const c of checks) if ([...subject.matchAll(c.re)].some(m => !c.ok?.(m[0]))) findings.push({where: `commit ${h}`, what: `${c.name} in message`, text: subject});
}

console.log(`Privacy check: ${files.length} tracked files, ${git('rev-list', '--count', 'HEAD')} commit(s), ${extra.length} private term(s) from .privacy-terms`);
if (!findings.length) { console.log('No findings.'); process.exit(0); }
for (const f of findings) console.log(`  [${f.what}] ${f.where}\n      ${f.text}`);
console.log(`${findings.length} finding(s). Review before publishing.`);
process.exit(1);
