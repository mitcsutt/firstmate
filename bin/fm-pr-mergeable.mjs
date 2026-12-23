// fm-pr-mergeable.mjs - the reader behind bin/fm-pr-mergeable.sh: turns the
// captain's own open PRs that are ready to merge into one dashboard question each,
// and flags PRs whose required reviewers are not all requested.
//
// bin/fm-pr-mergeable.sh owns the usage, the opt-in flag and the watcher check;
// this module owns the rule and every record it writes. It reads PRs through
// bin/fm-prs.sh mine --json (never GitHub directly, apart from the branch-rules
// read) and files asks through bin/fm-ask.mjs, so the page and this check agree
// about a record. It never comments on, edits, reviews or merges a PR.
//
// MERGEABLE: a non-draft open PR is mergeable when GitHub's own review decision
// is APPROVED (or the repo requires no review and at least one approval stands
// with no change request), the checks have passed, and it is up to date (CLEAN),
// or BEHIND (asked as "update the branch, then merge"), or BLOCKED only by review
// threads the captain already answered (asked as "resolve them, then merge"). A
// thread whose last comment is the reviewer's keeps the PR out.
//
// ONE QUESTION PER PR. A question ask (source github-mergeable, source_ref
// <repo>#<number>@<head>, the PR as its first link) under Needs your answer,
// because the captain can act on it now. Its first option (verb go) is the merge
// Firstmate makes; the second (verb changes) sends a note and merges nothing.
// Deduped on (PR URL, head): the same head never asks twice, an open sign-off from
// any other source suppresses a new one, a new head updates an unanswered ask in
// place, and a new head after the captain answered files a fresh one unless it
// is only a base-branch merge onto the answered head. A PR that stops being
// mergeable has its ask closed; the same head turning mergeable again reopens
// that ask without a second wake line. An open wait ask naming the PR is closed
// when the question is filed. Every run first turns any still-unanswered open
// sign-off this check filed earlier (subject prready) into the same question in
// place, keeping its id and held task; an answered or held one is left alone.
//
// MERGE PATH. Each question also gets a captain-held backlog task carrying the
// PR URL (bin/fm-captain-hold.sh hold) and data/<task>/merge-question.json, so
// the dashboard's merge answer releases it and bin/fm-pr-merge.sh accepts it as
// its record (bin/fm-merge-question-lib.sh). Without a task the ask is still
// filed and the captain merges on GitHub.
//
// REVIEWERS. A non-draft PR that is not approved and has too few approvals plus
// pending human requests (the required count comes from the branch rules or the
// branch protection the viewer can read), no code owner requested where the
// branch demands one and CODEOWNERS assigns an owner to at least one file the PR
// changes, or nobody requested at all where review is required, gets one
// question ask, filed once until the condition clears.
//
// DEPLOY HEALTH. A merge question for a repo whose default branch is failing a
// push-triggered workflow (the latest completed run of any such workflow) is still
// filed, so the captain sees the PR, but leads with a DEPLOY ON MAIN IS FAILING
// line naming the run and when it started, a chip, and Hold as the recommended
// option. One lookup per repo per run; a failed lookup files the question as before
// and says the deploy could not be checked.
//
// READS AND COST. One fm-prs.sh read per run, at most every FM_PR_MERGEABLE_INTERVAL
// seconds (900). Branch rules are one REST read per distinct repo and base, cached
// 24 hours in state/pr-mergeable.json; when they require code owner review, up to
// three more reads look for the base branch's CODEOWNERS, cached with them (schema
// fm-pr-mergeable.v1), and one read per flagged PR lists its changed files so the
// CODEOWNERS patterns can be matched against them. A PR with approvals also reads
// its reviews, and team owners read membership of each approver: an approval from
// an owning user or team member covers that owner. If any of these cannot be read
// the check falls back to the coarser answer (any owner named at all, or not
// covered). A failed read
// changes nothing; the first failure after a success prints one line naming it,
// and a failure lasting an hour prints one more.
//
// Output: one line per new question (wake reasons read `check: pr-mergeable: ...`).
// Env: FM_HOME, FM_STATE_OVERRIDE, FM_DATA_OVERRIDE, FM_CONFIG_OVERRIDE,
// FM_PR_MERGEABLE_INTERVAL, FM_PR_MERGEABLE_NOW (epoch seconds), FM_PR_MERGEABLE_PRS
// (a command replacing bin/fm-prs.sh), FM_PR_MERGEABLE_GH (replacing gh),
// FM_PR_MERGEABLE_REVIEWERS (replacing bin/fm-pr-reviewers.sh).

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  addAsk, applyFields, closeAsk, homeDirs, listAsks, mutateAsk, reopenAsk, signoffCoverage,
} from './fm-ask.mjs';

const SOURCE = 'github-mergeable';
const MERGE = { verb: 'go', label: 'Merge it', detail: 'Firstmate merges it now.', who: 'firstmate' };
const CHANGES = { verb: 'changes', label: 'Needs changes', detail: 'Your note goes to Firstmate. Nothing merges; it asks again after new commits.', who: 'firstmate' };
const RULES_TTL = 24 * 3600;
const BLIND_REPEAT = 3600;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const oneLine = (text) => String(text).replace(/\s+/g, ' ').trim();
const ref = (p) => `${p.repo}#${p.number}`;

// Decides whether one PR (an fm-prs.v1 row) is mergeable now.
// Returns {mergeable, how: merge|update|resolve, threads, reason}.
export function judge(p) {
  const no = (reason) => ({ mergeable: false, reason });
  if (p.draft) return no('It is a draft.');
  const decision = p.review_decision || null;
  const approved = decision === 'APPROVED'
    || (decision === null && (p.approvals?.have || 0) >= 1 && p.review !== 'changes');
  if (!approved) return no(p.review === 'changes' ? 'Changes were requested.' : 'It is not approved.');
  if (p.checks !== 'pass') return no(p.checks === 'fail' ? 'A check is failing.' : 'Checks have not all passed.');
  if (p.sync === 'clean') return { mergeable: true, how: 'merge', threads: 0 };
  if (p.sync === 'behind') return { mergeable: true, how: 'update', threads: 0 };
  if (p.sync === 'blocked') {
    if (!(p.threads_open > 0)) return no('GitHub reports it blocked.');
    if (p.reply_needed > 0) return no('A reviewer is waiting on a reply to an open thread.');
    return { mergeable: true, how: 'resolve', threads: p.threads_open };
  }
  return no(p.sync === 'conflict' ? 'It conflicts with the base branch.' : 'GitHub has not settled its mergeability.');
}

// The reviewer-not-requested flag, or null. `rules` is {required, codeowner} or null.
export function reviewerFlag(p, rules) {
  if (p.draft || p.review_decision === 'APPROVED' || p.review_decision === 'CHANGES_REQUESTED' || p.review === 'changes') return null;
  const have = p.approvals?.have || 0;
  const asked = (p.requested || []).length;
  const required = rules?.required ?? p.approvals?.required ?? null;
  if (required !== null && have + asked < required) {
    return `${ref(p)} needs ${required} approval${required === 1 ? '' : 's'}: ${have} approved, ${asked ? `${asked} requested` : 'none requested'}.`;
  }
  if (rules?.codeowner === true && p.review_decision === 'REVIEW_REQUIRED' && !p.codeowner_pending) {
    return `${ref(p)} needs a code owner review and no code owner is requested.`;
  }
  if (required === null && p.review_decision === 'REVIEW_REQUIRED' && asked === 0) {
    return `${ref(p)} needs a review and nobody is requested.`;
  }
  return null;
}

// True when a CODEOWNERS text has at least one rule naming an owner.
export function codeownersOwn(text) {
  return String(text).split('\n').some((line) => {
    const rule = line.replace(/(^|\s)#.*$/, '').trim();
    return rule.split(/\s+/).length >= 2;
  });
}

// A CODEOWNERS pattern as a RegExp over repo-relative paths (gitignore-style).
function ownerPattern(pat) {
  const dirOnly = pat.endsWith('/');
  let body = pat.replace(/\/+$/, '');
  const anchored = body.startsWith('/') || body.includes('/');
  body = body.replace(/^\//, '');
  let re = '';
  for (let i = 0; i < body.length; i += 1) {
    const c = body[i];
    if (c === '*' && body[i + 1] === '*') {
      if (body[i + 2] === '/') { re += '(?:.*/)?'; i += 2; } else { re += '.*'; i += 1; }
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else if (c === '\\' && i + 1 < body.length) { i += 1; re += body[i].replace(/[.+^${}()|[\]\\]/g, '\\$&'); }
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${anchored ? '' : '(?:.*/)?'}${re}${dirOnly ? '/.*' : '(?:/.*)?'}$`);
}

// For each of `files` that CODEOWNERS owns, the owners of its last matching rule
// (a matching rule with no owners leaves the file unowned and is left out).
export function ownerGroups(text, files) {
  const rules = [];
  for (const line of String(text).split('\n')) {
    const tokens = line.replace(/(^|\s)#.*$/, '').trim().split(/\s+/).filter(Boolean);
    if (tokens.length) rules.push({ re: ownerPattern(tokens[0]), owners: tokens.slice(1) });
  }
  const groups = [];
  for (const f of files) {
    for (let i = rules.length - 1; i >= 0; i -= 1) {
      if (rules[i].re.test(f)) {
        if (rules[i].owners.length) groups.push(rules[i].owners);
        break;
      }
    }
  }
  return groups;
}

// True when CODEOWNERS (text) assigns an owner to at least one of `files`.
export const codeownersOwnAny = (text, files) => ownerGroups(text, files).length > 0;

// Read both this check's questions and the sign-offs it filed before them.
const legacy = (r) => r.kind === 'signoff';
const headOf = (r) => (legacy(r) ? (r.items || [])[0]?.head : String(r.source_ref || '').split('@')[1]) || null;
const urlOf = (r) => (legacy(r) ? (r.items || [])[0]?.url : (r.links || [])[0]?.url) || null;
const isAnswered = (r) => (legacy(r) ? Boolean((r.items || [])[0]?.answer) : Boolean(r.answer) && r.answer.action !== 'later');

// Turns this check's unanswered open prready sign-offs into merge questions in
// place: same id, key and held task, so re-running finds nothing left to move.
export function migrateSignoffs(asksDir, now = new Date()) {
  const moved = [];
  for (const r of listAsks(asksDir)) {
    if (r.kind !== 'signoff' || r.subject !== 'prready' || r.source !== SOURCE || r.status !== 'open') continue;
    const it = (r.items || [])[0];
    const pr = r.source_ref || (it && it.repo && it.number ? `${it.repo}#${it.number}` : null);
    if (!it || it.answer || !it.url || !pr) continue;
    mutateAsk(asksDir, r.id, (cur) => {
      const go = (cur.options || []).find((o) => o.verb === 'go') || MERGE;
      const head = cur.items[0].head;
      delete cur.subject;
      delete cur.items;
      delete cur.urgent;
      return applyFields(cur, {
        kind: 'question',
        title: `Merge ${pr}: ${cur.title}`,
        links: [{ label: pr, url: it.url }],
        source: SOURCE,
        source_ref: head ? `${pr}@${head}` : pr,
        options: [{ ...MERGE, label: go.label, detail: go.detail || MERGE.detail }, CHANGES],
      }, now, { reclassify: true });
    }, now);
    moved.push(r.id);
  }
  return moved;
}

const prUrls = (r) => [...new Set([
  ...(r.links || []).map((l) => l.url),
  ...(String(r.title || '').match(/https?:\/\/[^\s)]+\/pull\/\d+/g) || []),
].filter(Boolean))];

// config/pr-not-mine: one pattern per line, repo#number or a repo glob (acme/*), # comments.
function notMineMatcher(configDir) {
  let text = '';
  try {
    text = fs.readFileSync(path.join(configDir, 'pr-not-mine'), 'utf8');
  } catch {
    return () => false;
  }
  const rules = text.split('\n').map((l) => l.replace(/(^|\s)#.*$/, '').trim()).filter(Boolean).map((pat) => ({
    whole: pat.includes('#'),
    re: new RegExp(`^${pat.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i'),
  }));
  return (p) => rules.some((r) => r.re.test(r.whole ? `${p.repo}#${p.number}` : p.repo));
}

const mergeOnlyOn = (p, head) =>Boolean(head) && (p.head_parents || []).length === 2 && p.head_parents.includes(head);

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value)}\n`);
  fs.renameSync(tmp, file);
}

function run(cmd, args, env, seconds) {
  return spawnSync(cmd, args, { env, encoding: 'utf8', timeout: seconds * 1000, stdio: ['ignore', 'pipe', 'pipe'] });
}

export function poll(env = process.env, out = (line) => process.stdout.write(`${line}\n`)) {
  const dirs = homeDirs(env);
  const dataDir = env.FM_DATA_OVERRIDE || path.join(dirs.home, 'data');
  const stateFile = path.join(dirs.state, 'pr-mergeable.json');
  const now = Number(env.FM_PR_MERGEABLE_NOW) || Math.floor(Date.now() / 1000);
  const asked = Number(env.FM_PR_MERGEABLE_INTERVAL);
  const interval = env.FM_PR_MERGEABLE_INTERVAL !== undefined && asked >= 0 ? asked : 900;
  const iso = new Date(now * 1000);
  const childEnv = { ...env, FM_HOME: dirs.home, FM_STATE_OVERRIDE: dirs.state, FM_DATA_OVERRIDE: dataDir, FM_CONFIG_OVERRIDE: dirs.config, GH_PROMPT_DISABLED: '1' };

  let st = readJson(stateFile, null);
  if (!st || st.schema !== 'fm-pr-mergeable.v1' || typeof st.prs !== 'object') st = { schema: 'fm-pr-mergeable.v1', attempt_at: 0, prs: {}, rules: {}, blind: null };
  st.rules ||= {};
  migrateSignoffs(dirs.asks, iso);
  if (st.attempt_at && now - st.attempt_at < interval) return 0;
  st.attempt_at = now;
  fs.mkdirSync(dirs.asks, { recursive: true });

  const failed = (why) => {
    const text = oneLine(why).slice(0, 160);
    const login = /auth|login|credential|401|403 /i.test(text);
    const named = login ? `needs a GitHub login (run gh auth login): ${text}` : text;
    if (!st.blind) st.blind = { since: now, reported_at: null, repeated: false };
    if (st.blind.reported_at === null) {
      out(`blind: the GitHub read failed, so no merge or reviewer question can be filed or closed until it recovers: ${named}`);
      st.blind.reported_at = now;
    } else if (!st.blind.repeated && now - st.blind.since >= BLIND_REPEAT) {
      out(`still blind after an hour: ${named}`);
      st.blind.repeated = true;
    }
    writeJson(stateFile, st);
    return 0;
  };

  const prsCmd = env.FM_PR_MERGEABLE_PRS || path.join(root, 'bin', 'fm-prs.sh');
  const read = run(prsCmd, ['mine', '--json'], childEnv, 25);
  if (read.error || read.status !== 0) return failed(read.error ? read.error.message : (read.stderr || `fm-prs exit ${read.status}`).trim().split('\n').slice(-1)[0]);
  let doc;
  try {
    doc = JSON.parse(read.stdout);
    if (!Array.isArray(doc.prs)) throw new Error('no prs list');
  } catch (e) {
    return failed(`unreadable fm-prs output: ${e.message}`);
  }
  st.blind = null;

  const ghCmd = env.FM_PR_MERGEABLE_GH || 'gh';
  const deadline = Date.now() + 15000;
  // The base branch's CODEOWNERS text: a string ('' when the file is absent), or null
  // when it could not be read. The first of .github/, the root and docs/ wins.
  function codeownersText(p) {
    for (const where of ['.github/CODEOWNERS', 'CODEOWNERS', 'docs/CODEOWNERS']) {
      const r = run(ghCmd, ['api', '-H', 'Accept: application/vnd.github.raw', `repos/${p.repo}/contents/${where}?ref=${encodeURIComponent(p.base)}`], childEnv, 8);
      if (r.status === 0) return String(r.stdout);
      if (!/404|not found/i.test(`${r.stderr || ''}${r.stdout || ''}`)) return null;
    }
    return '';
  }
  // The PR's changed file paths, or null when they could not be read.
  function changedFiles(p) {
    if (Date.now() > deadline) return null;
    const r = run(ghCmd, ['api', '--paginate', `repos/${p.repo}/pulls/${p.number}/files`, '--jq', '.[].filename'], childEnv, 8);
    return r.status === 0 ? String(r.stdout).split('\n').filter(Boolean) : null;
  }
  // Logins whose latest review of the PR is an approval, lowercased, or null when unreadable.
  function approvers(p) {
    if (Date.now() > deadline) return null;
    const r = run(ghCmd, ['api', '--paginate', `repos/${p.repo}/pulls/${p.number}/reviews`, '--jq', '.[] | select(.user.login != null) | [.user.login, .state, .submitted_at] | @tsv'], childEnv, 8);
    if (r.status !== 0) return null;
    const latest = new Map();
    for (const line of String(r.stdout).split('\n').filter(Boolean)) {
      const [login, state, at] = line.split('\t');
      if (!['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(state)) continue;
      const key = login.toLowerCase();
      if (!latest.has(key) || latest.get(key).at <= at) latest.set(key, { state, at });
    }
    return [...latest].filter(([, v]) => v.state === 'APPROVED').map(([k]) => k);
  }
  const memberships = new Map();
  // true / false, or null when the team's membership could not be read.
  function inTeam(org, team, login) {
    const key = `${org}/${team}/${login}`.toLowerCase();
    if (memberships.has(key)) return memberships.get(key);
    let res = null;
    if (Date.now() <= deadline) {
      const r = run(ghCmd, ['api', `orgs/${org}/teams/${team}/memberships/${login}`], childEnv, 8);
      if (r.status === 0) res = true;
      else if (/404|not found/i.test(`${r.stderr || ''}${r.stdout || ''}`)) res = false;
    }
    memberships.set(key, res);
    return res;
  }
  // Whether an owner entry (@user, @org/team, or an email) is among the approvers.
  function ownerApproved(owner, who) {
    const o = owner.toLowerCase();
    if (!o.startsWith('@')) return false;
    const [org, team] = o.slice(1).split('/');
    if (!team) return who.includes(org);
    let unknown = false;
    for (const login of who) {
      const m = inTeam(org, team, login);
      if (m === true) return true;
      if (m === null) unknown = true;
    }
    return unknown ? null : false;
  }
  // Whether this PR still owes a code owner: the branch demands one, CODEOWNERS owns
  // a changed file, and no approving owner (user or team member) covers every owned
  // file. Unreadable CODEOWNERS, file list, reviews or team membership keeps the
  // coarse answer.
  function ownerDemanded(p, rules) {
    if (!rules || rules.codeowner !== true) return rules;
    const text = rules.owners;
    if (typeof text !== 'string') return rules;
    if (!codeownersOwn(text)) return { ...rules, codeowner: null };
    const files = changedFiles(p);
    if (!files || !files.length) return rules;
    const groups = ownerGroups(text, files);
    if (!groups.length) return { ...rules, codeowner: null };
    if (!(p.approvals?.have > 0)) return rules;
    const who = approvers(p);
    if (!who || !who.length) return rules;
    const covered = groups.every((g) => g.some((o) => ownerApproved(o, who) === true));
    return covered ? { ...rules, codeowner: null } : rules;
  }
  function rulesFor(p) {
    const key = `${p.repo}@${p.base}`;
    const hit = st.rules[key];
    if (hit && now - hit.at < RULES_TTL) return hit.data;
    if (Date.now() > deadline) return hit ? hit.data : null;
    const r = run(ghCmd, ['api', `repos/${p.repo}/rules/branches/${encodeURIComponent(p.base)}`], childEnv, 8);
    let list;
    try {
      list = r.status === 0 ? JSON.parse(r.stdout) : null;
    } catch {
      list = null;
    }
    if (!Array.isArray(list)) return hit ? hit.data : null;
    const prRules = list.filter((x) => x && x.type === 'pull_request').map((x) => x.parameters || {});
    const counts = prRules.map((x) => x.required_approving_review_count).filter((n) => Number.isInteger(n));
    const data = {
      required: counts.length ? Math.max(...counts) : null,
      codeowner: prRules.some((x) => x.require_code_owner_review === true) ? true : null,
    };
    if (data.codeowner) data.owners = codeownersText(p);
    st.rules[key] = { at: now, data };
    return data;
  }

  // The repo's default-branch push health, once per repo per pass: {failing: {name, url, at}},
  // {ok: true}, or {unknown: true} when gh could not answer (never a reason to withhold a question).
  const deploys = new Map();
  function deployHealth(repo) {
    if (deploys.has(repo)) return deploys.get(repo);
    let res = { unknown: true };
    if (Date.now() <= deadline) {
      const b = run(ghCmd, ['api', `repos/${repo}`, '--jq', '.default_branch'], childEnv, 8);
      const branch = b.status === 0 ? String(b.stdout).trim() : '';
      if (/^[^\s]+$/.test(branch)) {
        const r = run(ghCmd, ['api', `repos/${repo}/actions/runs?event=push&status=completed&branch=${encodeURIComponent(branch)}&per_page=30`, '--jq', '.workflow_runs[] | [.workflow_id, .name, .conclusion, .html_url, .run_started_at] | @tsv'], childEnv, 8);
        if (r.status === 0) {
          const seen = new Set();
          const failing = [];
          for (const line of String(r.stdout).split('\n').filter(Boolean)) {
            const [wf, name, conclusion, url, at] = line.split('\t');
            if (['cancelled', 'skipped', 'neutral', 'stale'].includes(conclusion) || seen.has(wf)) continue;
            seen.add(wf);
            if (['failure', 'timed_out', 'startup_failure'].includes(conclusion)) failing.push({ name, url, at });
          }
          res = failing.length ? { failing: failing[0] } : { ok: true };
        }
      }
    }
    deploys.set(repo, res);
    return res;
  }

  const open = doc.prs.filter((p) => p.url && p.repo && p.number);
  const live = new Set();
  const notMine = notMineMatcher(dirs.config);
  const task = taskTools(childEnv, dataDir);
  const upsert = {
    title: (p) => p.title,
    fields(p, v, taskId) {
      const bullets = ['Approved and the checks have passed.'];
      if (v.how === 'update') bullets.push('It is behind its base branch: Firstmate updates the branch, then merges.');
      else if (v.how === 'resolve') bullets.push(`${v.threads} answered review thread${v.threads === 1 ? ' is' : 's are'} still open: resolve ${v.threads === 1 ? 'it' : 'them'} on GitHub, then merge.`);
      else bullets.push('It is up to date with its base branch.');
      const options = [{ ...MERGE }, { ...CHANGES }];
      const deploy = deployHealth(p.repo);
      if (v.how === 'update') Object.assign(options[0], { label: 'Update the branch, then merge', detail: 'Firstmate updates the branch, then merges it once the checks pass.' });
      else if (v.how === 'resolve') Object.assign(options[0], { label: 'Merge it once resolved', detail: 'Resolve the answered threads on GitHub; Firstmate then merges it.' });
      let recommend;
      let chips = [];
      if (deploy.failing) {
        const since = deploy.failing.at ? ` since ${String(deploy.failing.at).replace('T', ' ').replace(/:\d\d(\.\d+)?Z$/, ' UTC')}` : '';
        bullets.unshift(`DEPLOY ON MAIN IS FAILING${since}: ${deploy.failing.url} (${deploy.failing.name}). Merging now lands on a broken deploy; Hold is recommended.`);
        options.unshift({ verb: 'hold', label: 'Hold', detail: 'Nothing merges. Ask again once the deploy on main is green.', who: 'nobody' });
        recommend = 1;
        chips = ['Deploy on main failing'];
      } else if (deploy.unknown) bullets.push('The deploy on main could not be checked, so its health is unknown.');
      return {
        title: `Merge ${ref(p)}: ${p.title}`,
        chips,
        ...(recommend ? { recommend } : {}),
        context: bullets.map((b) => `- ${b}`).join('\n'),
        links: [{ label: ref(p), url: p.url }],
        source: SOURCE,
        source_ref: `${ref(p)}@${p.head}`,
        options,
        checked_at: iso.toISOString(),
        ...(taskId ? { task: taskId, release: true } : {}),
      };
    },
  };
  const sig = (f) => JSON.stringify([f.title, f.context, f.source_ref, (f.links || []).map((l) => l.url), (f.options || []).map((o) => o.label), f.chips]);

  const ours = () => listAsks(dirs.asks).filter((r) => (r.kind === 'question' || legacy(r)) && r.source === SOURCE);
  const mineFor = (url) => ours().filter((r) => r.status !== 'closed' && urlOf(r) === url);
  // Sign-off coverage from every source, plus the heads a person or this check has
  // already settled for a PR: any answered ask naming the PR URL (a null head covers
  // every head), and a check ask closed without an answer, unless it was closed because
  // the PR stopped being mergeable (that one reopens when the same head turns green).
  function coverage() {
    const cov = signoffCoverage(listAsks(dirs.asks).filter((r) => r.kind === 'signoff'));
    const tracked = new Set(Object.values(st.prs).map((s) => s.closed_ask).filter(Boolean));
    const asked = new Map();
    for (const r of listAsks(dirs.asks)) {
      if (legacy(r) || String(r.key || '').startsWith('reviewers-')) continue;
      const answered = Boolean(r.answer) && r.answer.action !== 'later';
      const closedUnanswered = r.source === SOURCE && r.status === 'closed' && !r.answer && !tracked.has(r.id);
      if (!answered && !closedUnanswered) continue;
      for (const url of prUrls(r)) asked.set(url, [...(asked.get(url) || []), headOf(r)]);
    }
    return {
      filed: cov.filed,
      isCovered: (url, head) => cov.isCovered(url, head) || (asked.get(url) || []).some((h) => h === null || h === head),
      heads: (url) => [...cov.heads(url), ...(asked.get(url) || []).filter(Boolean)],
    };
  }
  // True when a captain-held backlog task other than this check's own merge tasks
  // names the PR. Read once per run, and only when a question is about to be filed.
  let holds = null;
  function heldElsewhere(url) {
    if (holds === null) {
      const r = run(path.join(root, 'bin', 'fm-captain-hold.sh'), ['holds'], childEnv, 20);
      try {
        holds = r.status === 0 ? JSON.parse(r.stdout) : [];
      } catch {
        holds = [];
      }
      holds = holds.filter((h) => h && !fs.existsSync(path.join(dataDir, String(h.id), 'merge-question.json')));
    }
    const at = new RegExp(`${url.replace(/[.+^${}()|[\]\\?*]/g, '\\$&')}(?!\\d)`);
    return holds.some((h) => at.test(`${h.title || ''} ${h.reason || ''}`));
  }
  const closeQuiet = (rec, why, keepTask = false) => {
    closeAsk(dirs.asks, rec.id, why, iso);
    if (!keepTask && rec.task) task.retire(rec.task);
  };

  for (const p of open) {
    live.add(p.url);
    const v = judge(p);
    const prev = st.prs[p.url] || {};
    const recs = mineFor(p.url);
    if (notMine(p)) {
      for (const r of recs) closeQuiet(r, 'Listed in config/pr-not-mine.');
      const q = prev.reviewer_ask ? listAsks(dirs.asks).find((r) => r.id === prev.reviewer_ask) : null;
      if (q && q.status !== 'closed') closeAsk(dirs.asks, q.id, 'Listed in config/pr-not-mine.', iso);
      st.prs[p.url] = { ...prev, reviewer_ask: null };
      continue;
    }
    const cov = coverage();

    if (cov.filed(SOURCE).has(p.url)) {
      for (const r of recs) closeQuiet(r, 'Firstmate filed its own sign-off for this PR.');
    } else if (!v.mergeable) {
      for (const r of recs.filter((x) => !isAnswered(x))) {
        closeQuiet(r, v.reason, true);
        st.prs[p.url] = { ...prev, closed_ask: r.id, closed_head: p.head, task: r.task || prev.task || null };
      }
    } else {
      const rec = recs[0];
      let file = true;
      if (rec) {
        if (isAnswered(rec)) {
          if (headOf(rec) === p.head || mergeOnlyOn(p, headOf(rec))) file = false;
          else closeQuiet(rec, 'New commits since your answer; asking again.');
        } else {
          file = false;
          const f = upsert.fields(p, v, rec.task);
          if (sig(f) !== sig(rec)) {
            mutateAsk(dirs.asks, rec.id, (cur) => {
              applyFields(cur, f, iso);
              return cur;
            }, iso);
          }
          st.prs[p.url] = { ...prev, ask: rec.id, task: rec.task || prev.task || null, closed_ask: null };
        }
      }
      if (file && !cov.isCovered(p.url, p.head) && !cov.heads(p.url).some((h) => mergeOnlyOn(p, h)) && !heldElsewhere(p.url)) {
        const back = prev.closed_ask && prev.closed_head === p.head ? listAsks(dirs.asks).find((r) => r.id === prev.closed_ask) : null;
        if (back && back.kind === 'question' && back.status === 'closed' && !isAnswered(back)) {
          reopenAsk(dirs.asks, back.id, iso);
          mutateAsk(dirs.asks, back.id, (cur) => applyFields(cur, upsert.fields(p, v, back.task), iso), iso);
          st.prs[p.url] = { ...prev, ask: back.id, task: back.task || null, closed_ask: null };
        } else {
          if (prev.task) task.retire(prev.task);
          const taskId = task.make(p);
          const rec2 = addAsk(dirs.asks, { kind: 'question', key: `merge-${ref(p)}`, ...upsert.fields(p, v, taskId) }, iso);
          for (const w of listAsks(dirs.asks).filter((x) => x.kind === 'wait' && x.status !== 'closed' && (x.links || []).some((l) => l.url === p.url))) {
            closeAsk(dirs.asks, w.id, `Approved and mergeable; replaced by ${rec2.id}.`, iso);
          }
          st.prs[p.url] = { ...prev, ask: rec2.id, task: taskId, closed_ask: null };
          out(`${p.url} is mergeable (${p.head}): filed ${rec2.id}`);
        }
      }
    }

    const unapproved = !p.draft && p.review_decision !== 'APPROVED' && p.review_decision !== 'CHANGES_REQUESTED' && p.review !== 'changes';
    const flag = reviewerFlag(p, unapproved ? ownerDemanded(p, rulesFor(p)) : null);
    const cur = st.prs[p.url] || {};
    if (flag && !cur.reviewer_ask) {
      const hint = task.suggest(p.url);
      const q = addAsk(dirs.asks, {
        kind: 'question',
        key: `reviewers-${ref(p)}`,
        title: flag,
        links: [{ label: 'PR', url: p.url }],
        context: hint ? `- Recent authors of these files: ${hint}` : null,
        options: [
          { label: 'I will request them', detail: 'You request the reviewers on GitHub; Firstmate never does.', who: 'captain' },
          { label: 'Not needed', detail: 'Firstmate stops flagging this PR until it clears and comes back.', who: 'nobody' },
        ],
        checked_at: iso.toISOString(),
      }, iso);
      st.prs[p.url] = { ...cur, reviewer_ask: q.id };
      out(`${p.url} ${flag.replace(`${ref(p)} `, '')} (${q.id})`);
    } else if (!flag && cur.reviewer_ask) {
      const q = listAsks(dirs.asks).find((r) => r.id === cur.reviewer_ask);
      if (q && q.status !== 'closed') closeAsk(dirs.asks, q.id, 'Reviewers are in place, or the PR was approved, merged or closed.', iso);
      st.prs[p.url] = { ...cur, reviewer_ask: null };
    }
  }

  const goneUrls = Object.keys(st.prs).filter((u) => !live.has(u));
  for (const url of goneUrls) {
    for (const r of mineFor(url)) closeQuiet(r, 'No longer open on GitHub: merged or closed.');
    const g = st.prs[url];
    if (g.closed_ask) {
      const r = listAsks(dirs.asks).find((x) => x.id === g.closed_ask);
      if (r && g.task) task.retire(g.task);
    }
    if (g.reviewer_ask) {
      const q = listAsks(dirs.asks).find((r) => r.id === g.reviewer_ask);
      if (q && q.status !== 'closed') closeAsk(dirs.asks, q.id, 'The PR is no longer open on GitHub.', iso);
    }
    delete st.prs[url];
  }
  writeJson(stateFile, st);
  return 0;
}

function taskTools(env, dataDir) {
  const hold = path.join(root, 'bin', 'fm-captain-hold.sh');
  const tasks = path.join(root, 'bin', 'fm-tasks-axi.sh');
  return {
    make(p) {
      const num = String(p.number);
      const room = 64 - 'merge-'.length - 1 - num.length - 1 - String(p.head).length;
      const repo = p.repo.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').slice(0, room);
      const id = `merge-${repo}-${num}-${p.head}`;
      const title = oneLine(`Merge ${ref(p)}: ${p.title}`.replace(/[()]/g, '')).slice(0, 120);
      const r = run(hold, ['hold', id, '--title', title, '--reason', `Merge question for ${p.url}. A go answer releases this hold and Firstmate merges it through bin/fm-pr-merge.sh.`], env, 20);
      if (r.error || r.status !== 0) {
        process.stderr.write(`pr-mergeable: no held task for ${p.url}; the question is filed without one: ${oneLine(r.stderr || r.error?.message || '').slice(0, 160)}\n`);
        return null;
      }
      const dir = path.join(dataDir, id);
      fs.mkdirSync(dir, { recursive: true });
      writeJson(path.join(dir, 'merge-question.json'), {
        schema: 'fm-merge-question.v1', task: id, url: p.url, repo: p.repo, number: p.number, head: p.head, created_at: new Date().toISOString(),
      });
      return id;
    },
    retire(id) {
      run(tasks, ['done', id], env, 20);
    },
    suggest(url) {
      const cmd = env.FM_PR_MERGEABLE_REVIEWERS || path.join(root, 'bin', 'fm-pr-reviewers.sh');
      const r = run(cmd, [url], env, 20);
      if (r.error || r.status !== 0) return '';
      return r.stdout.split('\n').map((l) => l.split('\t')[0].trim()).filter((l) => /^[A-Za-z0-9-]+$/.test(l)).slice(0, 4).join(', ');
    },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] !== 'poll') {
    process.stderr.write('usage: fm-pr-mergeable.mjs poll\n');
    process.exitCode = 2;
  } else {
    try {
      process.exitCode = poll();
    } catch (err) {
      process.stderr.write(`pr-mergeable: ${err.stack || err}\n`);
      process.exitCode = 1;
    }
  }
}
