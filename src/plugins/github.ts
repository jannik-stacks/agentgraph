import type { FindWrite } from './subjects/catalog.ts';
import { readCheckoutWait } from './checkout.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { addAbortListener } from 'node:events';
import { requestSignal } from '../define.ts';
import { execFile } from 'node:child_process';
import { createHmac, createPrivateKey, randomUUID, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseEnv, promisify } from 'node:util';
import {
  Cache,
  Clock,
  Config,
  Duration,
  Effect,
  Exit,
  Option,
  Redacted,
  Result,
  Schedule,
  Schema,
  Stream,
  Semaphore,
  Struct,
} from 'effect';
import { type Applied, labelPrefix, readIssueNumber } from '../event.ts';
import { type Comment, type Event, type Issue } from './events.ts';
import {
  getStatusHeader,
  isPostedBy,
  makeBodyWithStatus,
  makePostableProposal,
  makePushResult,
  makeStatusLabel,
  removeRunLink,
} from './posts.ts';
import { definePlugin, engine, makeHandler, makePluginFiles, type PluginHost, Refused } from '../plugin.ts';
import type { Rpc } from 'effect/rpc';
import { setField } from './github/requests.ts';
import { findTriggerProjects, IssueTrigger, reviewTriggers } from './defaults.ts';
import { closedTrigger } from './closed.ts';
import { splitApprovalNote } from './pulls.ts';
import { makeRestorer, settledLookbackMs, takeStartEvents } from './starts.ts';
import { pickReadyEvents, pollEach } from './poll.ts';
import { parseJson, readFileUnder, writeFileUnder } from '../read.ts';
import { getSha } from '../hash.ts';
import { JsonValue } from '../meta.ts';
import { startGithubWebhook } from './webhook.ts';
import type { Proposal } from './proposal.ts';
import { Checkpoint } from '../record.ts';
import { type Checkout } from '../types.ts';
import { TrackerError, type SubjectFilter } from '../subjects.ts';
import {
  type SetHeader,
  type SetStatus,
  type StatusTracker,
  readIssueStatus,
  writeWantedLabels,
  writeIssueStatus,
  runThreadNotices,
} from './status.ts';
import { takeOutcomeDrafts, makeOutcomeTools, readTrackerKey, TrackerKey } from './outcomes.ts';
import {
  formatWithheldNote,
  isBotLogin,
  makeIssueFilter,
  makeSubjectHandlers,
  type SubjectBinding,
  parseIssueLinks,
  parseIssueSearch,
  type ProposalWrite,
} from './subjects.ts';
import type { RequestHost } from '../define.ts';
import { branchPrefix, isAgentBranch } from '../git.ts';
import * as push from './git/push.ts';
import { readSnapshot } from './git/requests.ts';

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
type User = { login: string; type?: string } | null | undefined;
type RestIssue = {
  updated_at?: string;
  id: number;
  number: number;
  title: string;
  body?: string | null;
  state: 'open' | 'closed';
  labels: (string | { name?: string })[];
  milestone?: { title: string } | null;
  user?: User;
  author_association?: string;
  html_url: string;
  repository_url: string;
  pull_request?: { merged_at?: string | null } | null;
  issue_dependencies_summary?: { total_blocked_by: number };
};
type RestPull = {
  number: number;
  updated_at?: string;
  merged_at?: string | null;
  head: { ref: string; sha: string; repo?: { full_name: string } | null };
  base: { ref: string; sha?: string };
};
type RestComment = {
  id: number;
  body?: string | null;
  user?: User;
  author_association: string;
  created_at: string;
  updated_at?: string;
  html_url: string;
  issue_url?: string;
  pull_request_url?: string;
  path?: string;
  line?: number | null;
  in_reply_to_id?: number;
};
type RestLineComment = RestComment & { pull_request_review_id: number | null };
type RestEvent = {
  id: number;
  event: string;
  actor?: User;
  created_at: string;
  issue?: Pick<RestIssue, 'number' | 'labels'>;
  label?: { name: string };
  requested_reviewer: User;
  requested_team: { slug: string } | null | undefined;
};
type RestCommit = {
  sha: string;
  author?: User;
  commit: {
    message: string;
    author?: { name?: string; date?: string } | null;
    committer?: { date?: string } | null;
  };
};
type RestCheck = {
  id: number;
  name: string;
  status: string;
  conclusion?: string | null;
  completed_at?: string | null;
  started_at?: string | null;
  app?: { slug?: string } | null;
};
type RestStatus = { id: number; context: string; state: string; updated_at: string; creator: User };
type ProjectColumnPage = {
  data?: {
    repository: {
      issues: {
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
        nodes: ({
          number: number;
          projectItems: {
            nodes: ({
              project: { number: number; owner: { login?: string } };
              fieldValueByName: { name: string; updatedAt: string } | null;
            } | null)[];
          };
        } | null)[];
      };
    };
  };
  errors?: { type?: string; message: string }[];
};
type RestReview = {
  id: number;
  state: string;
  body?: string | null;
  user?: User;
  author_association: string;
  submitted_at?: string | null;
};

const submitted = (reviews: RestReview[]) => {
  const at = new Map(reviews.flatMap(r => (r.submitted_at ? [[r.id, r.submitted_at] as const] : [])));
  return (c: RestLineComment): RestLineComment => ({
    ...c,
    created_at: at.get(c.pull_request_review_id ?? 0) ?? c.created_at,
  });
};

const api = 'https://api.github.com';
const columnQuery = `query($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    issues(states: OPEN, first: 100, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes { number projectItems(first: 20) { nodes {
        project { number owner { ... on User { login } ... on Organization { login } } }
        fieldValueByName(name: "Status") {
          ... on ProjectV2ItemFieldSingleSelectValue { name updatedAt }
        }
      } } }
    }
  }
}`;

const boardQuery = `query($owner: String!, $name: String!, $issue: Int!, $login: String!, $number: Int!, $field: String!) {
  repository(owner: $owner, name: $name) { issue(number: $issue) { id } }
  repositoryOwner(login: $login) {
    ... on ProjectV2Owner {
      projectV2(number: $number) {
        id
        field(name: $field) { ... on ProjectV2SingleSelectField { id options { id name } } }
      }
    }
  }
}`;
const addItemMutation = `mutation($project: ID!, $content: ID!) {
  addProjectV2ItemById(input: { projectId: $project, contentId: $content }) { item { id } }
}`;
const setFieldMutation = `mutation($project: ID!, $item: ID!, $field: ID!, $option: String!) {
  updateProjectV2ItemFieldValue(
    input: { projectId: $project, itemId: $item, fieldId: $field, value: { singleSelectOptionId: $option } }
  ) { projectV2Item { id } }
}`;
const clearFieldMutation = `mutation($project: ID!, $item: ID!, $field: ID!) {
  clearProjectV2ItemFieldValue(input: { projectId: $project, itemId: $item, fieldId: $field }) { projectV2Item { id } }
}`;
type Board = {
  repository: { issue: { id: string } };
  repositoryOwner: {
    projectV2: {
      id: string;
      field: { id: string; options: { id: string; name: string }[] } | Record<string, never> | null;
    } | null;
  } | null;
};

const readProjectToken: Effect.Effect<string, TrackerError> = Effect.gen(function* () {
  const set = yield* Effect.orElseSucceed(Config.option(Config.Redacted('AGENTGRAPH_PROJECT_TOKEN')), Option.none);
  const value = Option.match(set, { onNone: () => '', onSome: Redacted.value }).trim();
  if (value) return value;
  return yield* Effect.tryPromise({
    try: () => promisify(execFile)('gh', ['auth', 'token']).then(out => out.stdout.trim()),
    catch: () => new TrackerError({ message: 'no token' }),
  }).pipe(Effect.filterOrFail(Boolean, () => new TrackerError({ message: 'no token' })));
});
const members = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
const writers = new Set(['admin', 'maintain', 'write']);
const refusals = new Set([404, 405, 409, 422]);
const unsent = new Set<Proposal['kind']>(['comment', 'ask', 'react', 'label', 'field']);

const hidden =
  /<!--[\s\S]*?(?:-->|$)|\u034f|[\u{e0100}-\u{e01ef}]|[\u00ad\u061c\u115f\u1160\u17b4\u17b5\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\u3164\ufeff\uffa0\u{e0000}-\u{e007f}]/gu;

// UNEXPECTED: GitHub hides an unclosed HTML comment and everything after it.
const visible = (text: string | null | undefined) => (text ?? '').replace(hidden, '');

const login = (user: User) => user?.login ?? 'ghost';
const isBot = (user: User) => user?.type === 'Bot' || isBotLogin(login(user));
const numberIn = (url = '') => Number(/\/(\d+)$/.exec(url)?.[1]);
const readLabelNames = (labels: RestIssue['labels'] = []) =>
  labels.map(l => (typeof l === 'string' ? l : (l.name ?? ''))).filter(Boolean);

const appJwt = (id: string, pem: string, now: number) => {
  const key = createPrivateKey(pem);
  if (key.asymmetricKeyType !== 'rsa') throw new Error('the GitHub App key must be an RSA private key');
  const iat = Math.floor(now / 1000) - 60;
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const input = `${part({ alg: 'RS256', typ: 'JWT' })}.${part({ iat, exp: iat + 600, iss: id })}`;
  return `${input}.${sign('sha256', Buffer.from(input), key).toString('base64url')}`;
};

const lastAt = (c: RestComment) => (c.updated_at && c.updated_at > c.created_at ? c.updated_at : c.created_at);

const toComment = (c: RestComment, self: string, trusted: boolean): Comment => {
  const author = login(c.user);
  const shown = trusted || author === `${self}[bot]`;
  const comment: Comment = {
    id: String(c.id),
    author,
    body: shown ? visible(c.body) : formatWithheldNote(author),
    at: c.created_at,
    ...(lastAt(c) !== c.created_at && { edited: lastAt(c) }),
    ...(c.path !== undefined && { path: c.path }),
    ...(typeof c.line === 'number' && { line: c.line }),
    ...(c.in_reply_to_id !== undefined && { under: String(c.in_reply_to_id) }),
  };
  return comment;
};

const toCommitEvent = (
  issue: number,
  c: RestCommit,
  at: string,
  shown: boolean,
  trusted = shown,
  why?: string
): Event => ({
  id: `commit-${c.sha}`,
  issue,
  kind: 'commit',
  actor: login(c.author),
  bot: isBot(c.author),
  trusted,
  at,
  commit: {
    sha: c.sha,
    title: shown ? visible(c.commit.message.split('\n')[0]) : formatWithheldNote(login(c.author), 'commit title', why),
  },
});

type Workspace = { checkout: typeof Checkout.Type; call: RequestHost['call'] };
const gitRequests = { ...push, readSnapshot };
const sendGit = <K extends keyof typeof gitRequests>(
  { checkout, call }: Workspace,
  name: K,
  input: Omit<Rpc.Payload<(typeof gitRequests)[K]>, 'work'>
) =>
  Effect.tryPromise({
    try: () =>
      call(gitRequests[name], { ...input, work: checkout } as never) as Promise<Rpc.Success<(typeof gitRequests)[K]>>,
    catch: e => new TrackerError({ message: e instanceof Error ? e.message : String(e) }),
  });

const quoteRefs = (text: string, repo: string) => {
  const name = RegExp.escape(repo);
  const ref = new RegExp(
    `https://github\\.com/${name}/(?:issues|pull)/(\\d+)(?:#[\\w-]+)?|(?<![\\w/&])(?:${name})?#(\\d+)\\b`,
    'gi'
  );
  return text
    .split(/(```[\s\S]*?(?:```|$)|`[^`\n]*`)/)
    .map((part, i) => (i % 2 ? part : part.replace(ref, (_, url, bare) => `\`${repo}#${url ?? bare}\``)))
    .join('');
};

const refPath = (branch: string) =>
  branch.split('/').some(part => !part || part === '.' || part === '..')
    ? Effect.fail(new TrackerError({ status: 422, message: `invalid branch "${branch}"` }))
    : Effect.succeed(`heads/${branch.split('/').map(encodeURIComponent).join('/')}`);

const discover = <A, R>(read: Effect.Effect<A, TrackerError, R>) =>
  read.pipe(
    Effect.timeoutOrElse({
      duration: '30 seconds',
      orElse: () => Effect.fail(new TrackerError({ message: 'startup label discovery timed out' })),
    })
  );

const requester = (fetch: Fetch = (url, init) => globalThis.fetch(url, init)) => {
  const etags = new Map<string, { auth: string; version: string; etag: string; data: unknown; next?: string }>();
  let reset = 0;
  return <T>(method: string, path: string, auth: string, body?: unknown, version = '2022-11-28') =>
    Effect.gen(function* () {
      const url = path.startsWith('https://') ? path : api + path;
      const entry = method === 'GET' ? etags.get(url) : undefined;
      const cached = entry?.auth === auth && entry.version === version ? entry : undefined;
      const again = method !== 'POST' || path.endsWith('/access_tokens');
      const send = Effect.gen(function* () {
        for (let now = yield* Clock.currentTimeMillis; now < reset; now = yield* Clock.currentTimeMillis) {
          const wait = Effect.sleep(reset - now);
          const signal = requestSignal.getStore();
          if (!signal) yield* wait;
          else
            yield* Effect.raceFirst(
              wait,
              Effect.callback<never>(resume => {
                const listener = addAbortListener(signal, () => resume(Effect.interrupt));
                return Effect.sync(() => listener[Symbol.dispose]());
              })
            );
        }
        return yield* Effect.tryPromise({
          try: async signal => {
            const res = await fetch(url, {
              method,
              signal,
              headers: {
                Accept: 'application/vnd.github+json',
                Authorization: `Bearer ${auth}`,
                'X-GitHub-Api-Version': version,
                'User-Agent': 'agentgraph',
                ...(cached && { 'If-None-Match': cached.etag }),
                ...(body !== undefined && { 'Content-Type': 'application/json' }),
              },
              ...(body !== undefined && { body: JSON.stringify(body) }),
            });
            if (again && res.status >= 502 && res.status <= 504) throw new Error(`status ${res.status}`);
            return { status: res.status, ok: res.ok, headers: res.headers, text: await res.text() };
          },
          catch: e => new TrackerError({ message: `GitHub ${method} ${path}: ${String(e)}`, busy: true }),
        }).pipe(
          Effect.timeoutOrElse({
            duration: '30 seconds',
            orElse: () => Effect.fail(new TrackerError({ message: `GitHub ${method} ${path} timed out`, busy: true })),
          })
        );
      }).pipe(Effect.retry({ schedule: Schedule.exponential('1 second'), times: again ? 4 : 0 }));
      let res = yield* send;
      while (
        res.status === 429 ||
        (res.status === 403 && (res.headers.get('x-ratelimit-remaining') === '0' || /rate limit/i.test(res.text)))
      ) {
        const now = yield* Clock.currentTimeMillis;
        const retry = Number(res.headers.get('retry-after')) || 0;
        const until = Math.max(
          Number(res.headers.get('x-ratelimit-reset')) * 1000 || now + (retry > 0 ? retry * 1000 : 60_000),
          now + Math.max(retry * 1000, 1000)
        );
        if (until > reset) {
          reset = until;
          yield* Effect.logWarning(`GitHub rate limit reached; calls wait until ${new Date(until).toISOString()}`);
        }
        res = yield* send;
      }
      if (res.status === 304 && cached) return cached as { data: T; next?: string };
      if (!res.ok) {
        const message = `GitHub ${method} ${path} failed with ${res.status}: ${res.text.slice(0, 200)}`;
        return yield* new TrackerError({ status: res.status, message });
      }
      const data = yield* Effect.try({
        try: () => (res.status === 204 ? undefined : JSON.parse(res.text)) as T,
        catch: () => new TrackerError({ message: `GitHub ${method} ${path} answered with invalid JSON` }),
      });
      const next = /<([^>]+)>;\s*rel="next"/.exec(res.headers.get('link') ?? '')?.[1];
      const out = { data, ...(next && { next }) };
      const etag = res.headers.get('etag');
      if (method === 'GET' && etag) {
        etags.delete(url);
        etags.set(url, { auth, version, etag, ...out });
        if (etags.size > 1000) etags.delete(etags.keys().next().value!);
      }
      return out;
    }).pipe(
      Effect.retry({ times: 1, while: e => method === 'GET' && e.message.endsWith('answered with invalid JSON') })
    );
};

const scopes = {
  read: { contents: 'read', issues: 'read', pull_requests: 'read' },
  checks: { checks: 'read', statuses: 'read' },
  comment: { issues: 'write', pull_requests: 'write' },
  issue: { issues: 'write' },
  push: { contents: 'write' },
  pull_request: { contents: 'read', pull_requests: 'write' },
  merge: { contents: 'write', pull_requests: 'write' },
  repos: { metadata: 'read' },
} as const;
type TokenScope = keyof typeof scopes;
type AppToken = (scope: TokenScope, refused?: string) => Effect.Effect<string, TrackerError>;
const freshMs = 5_000;

const appToken = (
  app: { repo: string; id: string; key: Redacted.Redacted },
  request: ReturnType<typeof requester>
): AppToken => {
  const tokens = new Map<TokenScope, { value: string; expires: number; minted: number }>();
  const minting = Semaphore.makeUnsafe(1);
  return (scope, refused) =>
    minting.withPermits(1)(
      Effect.suspend(() => {
        const token = tokens.get(scope);
        const kept = token && (token.value !== refused || Date.now() - token.minted < freshMs);
        if (kept && token.expires - 60_000 > Date.now()) return Effect.succeed(token.value);
        return asApp(app, signed =>
          Effect.gen(function* () {
            const { data: installation } = yield* request<{ id: number }>(
              'GET',
              `/repos/${app.repo}/installation`,
              signed
            );
            const { data } = yield* request<{ token: string; expires_at: string }>(
              'POST',
              `/app/installations/${installation.id}/access_tokens`,
              signed,
              { permissions: scopes[scope], ...(scope !== 'repos' && { repositories: [app.repo.split('/')[1]] }) }
            );
            tokens.set(scope, { value: data.token, expires: Date.parse(data.expires_at), minted: Date.now() });
            return data.token;
          })
        );
      })
    );
};

// UNEXPECTED: a token GitHub narrows to some repos or permissions loses private contents and pull requests ~10s after it is minted, answering 404; a new token reads them again.
const authed = <T>(token: AppToken, scope: TokenScope, call: (token: string) => Effect.Effect<T, TrackerError>) =>
  Effect.flatMap(token(scope), t =>
    Effect.catchIf(
      call(t),
      e => e.status === 401 || e.status === 404,
      e => Effect.flatMap(token(scope, t), fresh => (fresh === t ? Effect.fail(e) : call(fresh)))
    )
  );

const asApp = <T>(
  app: { id: string; key: Redacted.Redacted },
  call: (jwt: string) => Effect.Effect<T, TrackerError>
) => {
  const signed = Effect.try({
    try: () => appJwt(app.id, Redacted.value(app.key), Date.now()),
    catch: e => new TrackerError({ message: (e as Error).message }),
  }).pipe(Effect.flatMap(call));
  return Effect.catchIf(
    signed,
    e => e.status === 401,
    () => signed
  );
};

const readAppSlug = (app: { id: string; key: Redacted.Redacted }, request: ReturnType<typeof requester>) =>
  asApp(app, signed => request<{ slug: string }>('GET', '/app', signed)).pipe(Effect.map(({ data }) => data.slug));

export const makeGithub = (
  app: { repo: string; id: string; key: Redacted.Redacted },
  options: {
    fetch?: Fetch;
    token?: AppToken;
    trust?: readonly string[] | undefined;
    studio?: string;
    fork?: { repo: string; token: AppToken };
  } = {},
  projectToken = readProjectToken
) => {
  const { trust, studio, fork } = options;
  const send = requester(options.fetch);
  const [owner, name] = app.repo.split('/');
  const upstream = `/repos/${app.repo}`.toLowerCase();
  const guard =
    (mutations: boolean): typeof send =>
    (method, path, auth, body, version) => {
      const target = (path.startsWith(api) ? path.slice(api.length) : path).toLowerCase();
      const writesUpstream =
        method !== 'GET' &&
        (target === upstream || target.startsWith(`${upstream}/`) || target.startsWith(`${upstream}?`));
      const mutates =
        !mutations && target === '/graphql' && /\bmutation\b/.test(String((body as { query?: string })?.query));
      return fork && (writesUpstream || mutates)
        ? Effect.fail(new TrackerError({ message: `${app.repo} is read only in fork mode: ${method} ${path}` }))
        : send(method, path, auth, body, version);
    };
  const request = guard(false);
  const forkRequest = guard(true);
  const search = requester(options.fetch);
  const token = options.token ?? appToken(app, request);
  const graphql = <T>(auth: string, query: string, variables: Record<string, unknown>) =>
    request<{ data?: T; errors?: { type?: string; message: string }[] }>('POST', '/graphql', auth, {
      query,
      variables,
    }).pipe(
      Effect.filterOrFail(
        ({ data }) => !data.errors?.length && data.data !== undefined,
        ({ data }) =>
          new TrackerError({
            message: data.errors?.map(e => [e.type, e.message].filter(Boolean).join(': ')).join('; ') ?? 'no data',
          })
      ),
      Effect.map(({ data }) => data.data!)
    );
  const heads = fork?.repo ?? app.repo;
  const [headOwner] = heads.split('/');
  const ghAs =
    (as: AppToken, via = request) =>
    <T>(method: string, path: string, body?: unknown, scope: TokenScope = 'read', version?: string) =>
      authed(as, scope, t => via<T>(method, path, t, body, version)).pipe(Effect.map(r => r.data));
  let operator: string | undefined;
  const readOperator = Effect.suspend(() =>
    !fork || operator !== undefined
      ? Effect.succeed(operator)
      : Effect.map(ghAs(token)<{ login: string }>('GET', '/user'), user => (operator = user.login))
  );
  const roles = Effect.runSync(
    Cache.makeWith(
      (name: string) =>
        authed(token, 'read', t =>
          request<{ permission: string; role_name: string }>(
            'GET',
            `/repos/${app.repo}/collaborators/${encodeURIComponent(name)}/permission`,
            t
          )
        ).pipe(
          Effect.map(({ data }) => writers.has(data.role_name) || writers.has(data.permission)),
          Effect.catchIf(
            e => e.status === 404 || (!!fork && e.status === 403),
            () => Effect.succeed(false)
          )
        ),
      { capacity: 1024, timeToLive: exit => (Exit.isSuccess(exit) ? '10 minutes' : 0) }
    )
  );
  const may = (user: User, association?: string) =>
    Effect.flatMap(readOperator, operator =>
      login(user) === operator && (trust?.includes(operator) ?? true)
        ? Effect.succeed(true)
        : isBot(user) || !(trust ? trust.includes(login(user)) : association === undefined || members.has(association))
          ? Effect.succeed(false)
          : Cache.get(roles, login(user))
    );
  const makeCommentEvent = (issue: number, c: RestComment, self: string, kind: Event['kind'] = 'comment') =>
    Effect.map(may(c.user, c.author_association), (trusted): Event => ({
      id: `${c.path === undefined ? 'comment' : 'review-comment'}-${c.id}`,
      issue,
      kind,
      actor: login(c.user),
      bot: isBot(c.user),
      trusted,
      at: lastAt(c),
      comment: toComment(c, self, trusted),
    }));

  const reviewed = (issue: number, r: RestReview, self: string) => {
    const kind =
      r.state === 'APPROVED' ? 'approved' : r.state === 'CHANGES_REQUESTED' ? 'changes_requested' : 'comment';
    if (!r.submitted_at || (kind === 'comment' && !visible(r.body).trim())) return Effect.succeed([]);
    return Effect.map(makeCommentEvent(issue, { ...r, created_at: r.submitted_at, html_url: '' }, self, kind), m =>
      splitApprovalNote({ ...m, id: `review-${r.id}`, ...(kind === 'comment' && { review: true }) })
    );
  };

  {
    const repo = `/repos/${app.repo}`;
    const headRepo = `/repos/${heads}`;
    const commitUrl = (sha: string) => `https://github.com/${heads}/commit/${sha}`;
    const isOwnPull = (pull?: RestPull) =>
      pull?.head.repo?.full_name === heads && (!fork || isAgentBranch(pull.head.ref));
    let slug: string | undefined;
    let id: string | undefined;
    const sealer = Effect.suspend(() =>
      id !== undefined
        ? Effect.succeed(id)
        : gh<{ node_id: string }>('GET', repo).pipe(Effect.map(r => (id = r.node_id)))
    ).pipe(Effect.map(id => (n: number, text: string) => sealRuns(`${id} ${n} ${text}`, app.key)));

    const me = Effect.suspend(() =>
      slug !== undefined ? Effect.succeed(slug) : readAppSlug(app, request).pipe(Effect.map(s => (slug = s)))
    );

    const gh = ghAs(token);
    const ghHead = ghAs(fork?.token ?? token, forkRequest);
    const gitData = <T>(method: string, path: string, body?: unknown) =>
      ghHead<T>(method, `${headRepo}/git/${path}`, body, method === 'GET' ? 'read' : 'push');

    const missing = <A, R>(effect: Effect.Effect<A, TrackerError, R>) =>
      Effect.catchIf(
        effect,
        e => e.status === 404,
        () => Effect.succeed(undefined)
      );

    const readParent = (number: number) =>
      authed(token, 'read', t => missing(request<RestIssue>('GET', `${repo}/issues/${number}/parent`, t))).pipe(
        Effect.map(r => r?.data)
      );

    const linkParent = (parent: number, child: { id: number; number: number }) =>
      gh('POST', `${repo}/issues/${parent}/sub_issues`, { sub_issue_id: child.id }, 'issue').pipe(
        Effect.as(undefined),
        Effect.catch(e => Effect.succeed(`could not link #${child.number} to #${parent}: ${e.message}`))
      );

    const readTip = (ref: string) =>
      Effect.map(missing(gitData<{ object: { sha: string } }>('GET', `ref/${ref}`)), r => r?.object.sha);

    const all = <T>(path: string, more: (page: T[]) => boolean = () => true) =>
      Stream.runCollect(
        Stream.paginate(path, url =>
          Effect.map(
            authed(token, 'read', t => request<T[]>('GET', url, t)),
            page => [page.data, Option.fromNullishOr(more(page.data) ? page.next : undefined)] as const
          )
        )
      );

    const toIssue = (i: RestIssue, self: string, trusted: boolean, pull?: RestPull, parent?: number): Issue => {
      const own = isOwnPull(pull);
      const author = login(i.user);
      const shown = trusted || author === `${self}[bot]`;
      return parseIssueLinks({
        number: i.number,
        title: shown ? visible(i.title) : formatWithheldNote(author, 'title'),
        body: shown ? visible(removeRunLink(i.body ?? '')) : formatWithheldNote(author, 'issue text'),
        ...(!shown && { withheld: true as const }),
        state: i.pull_request?.merged_at || pull?.merged_at ? 'merged' : i.state,
        labels: readLabelNames(i.labels),
        author,
        ...(i.milestone && { milestone: i.milestone.title }),
        ...(parent !== undefined && { parent }),
        ...(pull && {
          pull: {
            branch: own ? pull.head.ref : `${pull.head.repo?.full_name ?? 'unknown'}:${pull.head.ref}`,
            base: pull.base.ref,
            head: pull.head.sha,
            ...(pull.base.sha && { baseSha: pull.base.sha }),
          },
        }),
        url: i.html_url,
      });
    };

    const addBlockedBy = (i: RestIssue, t: Issue) =>
      i.issue_dependencies_summary?.total_blocked_by
        ? Effect.map(all<RestIssue>(`${repo}/issues/${i.number}/dependencies/blocked_by?per_page=100`), blocking =>
            parseIssueLinks({ ...t, dependsOn: blocking.map(b => b.number) })
          )
        : Effect.succeed(t);

    const kinds: Record<string, Event['kind']> = {
      merged: 'merged',
      closed: 'closed',
      reopened: 'reopened',
      labeled: 'label',
      unlabeled: 'unlabel',
      review_requested: 'review_requested',
    };
    const evented = (issue: Pick<RestIssue, 'number' | 'labels'>, e: RestEvent, merged: boolean) =>
      Effect.gen(function* () {
        const kind = kinds[e.event];
        if (!kind || (kind === 'closed' && merged) || ((kind === 'label' || kind === 'unlabel') && !e.label)) return [];
        const reviewer = e.requested_team?.slug ?? e.requested_reviewer?.login;
        const m = {
          id: `event-${e.id}`,
          issue: issue.number,
          kind,
          actor: login(e.actor),
          bot: isBot(e.actor),
          trusted: yield* may(e.actor),
          at: e.created_at,
          ...(e.label && { label: e.label.name }),
          ...(kind === 'review_requested' && reviewer !== undefined && { reviewer }),
        } satisfies Event;
        const labels = kind === 'reopened' ? readLabelNames(issue.labels) : [];
        return labels.length ? labels.map(label => ({ ...m, id: `${m.id}-${label}`, label })) : [m];
      });

    const listState = (state?: Issue['state']) => (state === undefined ? 'all' : state === 'open' ? 'open' : 'closed');

    const issues = (filter: Omit<SubjectFilter, 'query' | 'limit'> = {}) =>
      Effect.gen(function* () {
        const { labels = [], parent, branch } = filter;
        const state = filter.state === 'all' ? undefined : filter.state;
        if (branch !== undefined) {
          const self = yield* me;
          const query = new URLSearchParams({
            state: listState(state),
            head: `${headOwner}:${branch}`,
            per_page: '100',
          });
          const pulls = yield* gh<(RestIssue & RestPull)[]>('GET', `${repo}/pulls?${query}`);
          return (yield* Effect.forEach(pulls, p =>
            Effect.map(may(p.user, p.author_association), trusted => toIssue(p, self, trusted, p))
          )).filter(makeIssueFilter(filter));
        }
        const query = new URLSearchParams({
          state: listState(state),
          per_page: '100',
          ...(labels.length > 0 && { labels: labels.join(',') }),
        });
        const issues =
          parent === undefined
            ? yield* all<RestIssue>(`${repo}/issues?${query}`)
            : yield* all<RestIssue>(`${repo}/issues/${parent}/sub_issues?per_page=100`);
        const pulls = issues.some(i => i.pull_request)
          ? yield* all<RestPull>(`${repo}/pulls?state=${listState(state)}&per_page=100`)
          : [];
        const byNumber = new Map(pulls.map(p => [p.number, p]));
        const self = yield* me;
        return (yield* Effect.forEach(
          issues,
          i =>
            Effect.flatMap(may(i.user, i.author_association), trusted =>
              addBlockedBy(i, toIssue(i, self, trusted, byNumber.get(i.number), parent))
            ),
          { concurrency: 'unbounded' }
        )).filter(makeIssueFilter(filter));
      });

    const searchIssues = (query: string, options?: Pick<SubjectFilter, 'state' | 'limit'>) =>
      Effect.gen(function* () {
        const { terms, state, limit } = yield* parseIssueSearch(query, options);
        const params = new URLSearchParams({
          q: [`repo:${app.repo}`, 'is:issue', ...terms, ...(state === 'all' ? [] : [`state:${state}`])].join(' '),
          per_page: String(limit),
        });
        const found = yield* gh<{ items: RestIssue[] }>('GET', `/search/issues?${params}`);
        const self = yield* me;
        const kept = found.items
          .filter(
            issue =>
              !issue.pull_request &&
              issue.repository_url?.toLowerCase() === `${api}${repo}`.toLowerCase() &&
              (state === 'all' || issue.state === state)
          )
          .slice(0, limit);
        return yield* Effect.forEach(kept, issue =>
          Effect.map(may(issue.user, issue.author_association), trusted => toIssue(issue, self, trusted))
        );
      });

    const checked = (issue: number, sha: string) =>
      Effect.all([
        gh<{ check_runs: RestCheck[] }>('GET', `${repo}/commits/${sha}/check-runs?per_page=100`, undefined, 'checks'),
        gh<{ statuses: RestStatus[] }>('GET', `${repo}/commits/${sha}/status`, undefined, 'checks'),
      ]).pipe(
        Effect.map(([runs, status]): Event[] => [
          ...runs.check_runs.map(c => ({
            id: `check-run-${c.id}`,
            issue,
            kind: 'check' as const,
            actor: c.app?.slug ?? 'checks',
            bot: true,
            trusted: false,
            at: c.completed_at ?? c.started_at ?? '',
            check: { name: visible(c.name), conclusion: c.conclusion ?? c.status },
          })),
          ...status.statuses.map(s => ({
            id: `status-${s.id}`,
            issue,
            kind: 'check' as const,
            actor: login(s.creator),
            bot: isBot(s.creator),
            trusted: false,
            at: s.updated_at,
            check: { name: visible(s.context), conclusion: s.state },
          })),
        ]),
        Effect.catchIf(
          e => e.status === 403 || e.status === 404 || e.status === 422,
          () => Effect.succeed([])
        )
      );

    const readIssue = (number: number, history = true) =>
      Effect.gen(function* () {
        const self = yield* me;
        const issue = yield* gh<RestIssue>('GET', `${repo}/issues/${number}`);
        const isPull = !!issue.pull_request;
        if (!history) {
          const parent = yield* readParent(number);
          const pull = isPull ? yield* gh<RestPull>('GET', `${repo}/pulls/${number}`) : undefined;
          return {
            ...toIssue(issue, self, yield* may(issue.user, issue.author_association), pull, parent?.number),
            events: [],
          };
        }
        const none = Effect.succeed([]);
        const [comments, parent, pull, lined, reviews, commits, events] = yield* Effect.all(
          [
            all<RestComment>(`${repo}/issues/${number}/comments?per_page=100`),
            readParent(number),
            isPull ? gh<RestPull>('GET', `${repo}/pulls/${number}`) : Effect.succeed(undefined),
            isPull ? all<RestLineComment>(`${repo}/pulls/${number}/comments?per_page=100`) : none,
            isPull ? all<RestReview>(`${repo}/pulls/${number}/reviews?per_page=100`) : none,
            isPull ? all<RestCommit>(`${repo}/pulls/${number}/commits?per_page=100`) : none,
            all<RestEvent>(`${repo}/issues/${number}/events?per_page=100`),
          ],
          { concurrency: 'unbounded' }
        );
        const merged = events.some(e => e.event === 'merged');
        // UNEXPECTED: a fork's commits name their author by email alone, which anyone can claim.
        const own = isOwnPull(pull);
        const timeline: Event[] = [
          ...(yield* Effect.forEach([...comments, ...lined.map(submitted(reviews))], c =>
            makeCommentEvent(number, c, self)
          )),
          ...(yield* Effect.forEach(reviews, r => reviewed(number, r, self))).flat(),
          ...(yield* Effect.forEach(commits, c =>
            Effect.map(
              !own ? Effect.succeed(false) : login(c.author) === `${self}[bot]` ? Effect.succeed(true) : may(c.author),
              shown =>
                toCommitEvent(number, c, c.commit.author?.date ?? '', shown, false, own ? undefined : 'from a fork')
            )
          )),
          ...(yield* Effect.forEach(events, e => evented(issue, e, merged))).flat(),
          ...(pull ? yield* checked(number, pull.head.sha) : []),
        ];
        const trusted = yield* may(issue.user, issue.author_association);
        return {
          ...(yield* addBlockedBy(issue, toIssue(issue, self, trusted, pull, parent?.number))),
          events: timeline.sort((a, b) => a.at.localeCompare(b.at)),
        };
      });

    const subjects = new AsyncLocalStorage<Map<string, ReturnType<typeof readIssue>>>();
    const issue = (number: number, history = true) =>
      Effect.suspend(() => {
        const pass = subjects.getStore();
        if (!pass) return readIssue(number, history);
        const key = `${number}:${history}`;
        const read = pass.get(key) ?? Effect.runSync(Effect.cached(readIssue(number, history)));
        pass.set(key, read);
        return read;
      });

    const columns = Effect.runSync(
      Effect.cached(
        Effect.gen(function* () {
          const auth = yield* projectToken;
          const found: Event[] = [];
          let after: string | null = null;
          do {
            const page: ProjectColumnPage = (yield* request<ProjectColumnPage>('POST', '/graphql', auth, {
              query: columnQuery,
              variables: { owner, name, after },
            })).data;
            if (!page.data || page.errors?.some(e => e.type === 'INSUFFICIENT_SCOPES'))
              return yield* new TrackerError({ message: page.errors?.map(e => e.message).join('; ') ?? 'no data' });
            const { issues } = page.data.repository;
            for (const t of issues.nodes)
              for (const item of t?.projectItems.nodes ?? []) {
                const v = item?.fieldValueByName;
                if (!t || !item || !v?.name) continue;
                const by = item.project.owner.login ?? 'ghost';
                found.push({
                  id: `column-${by}/${item.project.number}-${t.number}-${v.updatedAt}`,
                  issue: t.number,
                  kind: 'field',
                  actor: by,
                  bot: isBotLogin(by),
                  trusted: by === owner,
                  at: v.updatedAt,
                  field: { project: `${by}/${item.project.number}`, field: 'Status', value: v.name },
                });
              }
            after = issues.pageInfo.hasNextPage ? issues.pageInfo.endCursor : null;
          } while (after);
          return found;
        }).pipe(
          Effect.catch(e =>
            Effect.as(
              Effect.logError(
                `Reading project columns needs a GitHub token with the read:project scope: run \`gh auth refresh -s read:project\`, or set AGENTGRAPH_PROJECT_TOKEN. (${e.message})`
              ),
              []
            )
          )
        )
      )
    );

    const started = new Map<string, Event[]>();
    const readStarts = (on: Parameters<typeof findTriggerProjects>[0]) =>
      Effect.gen(function* () {
        const labels = [
          ...new Set(
            Object.values(on ?? {}).flatMap(keys =>
              Schema.is(IssueTrigger)(keys.issues) && keys.issues?.label !== undefined ? [keys.issues.label] : []
            )
          ),
        ];
        if (!labels.length) return [];
        const query = new URLSearchParams({
          q: `repo:${app.repo} is:issue is:open label:${labels.map(label => JSON.stringify(label)).join(',')}`,
          per_page: '100',
        });
        const listed = yield* Stream.runCollect(
          Stream.paginate(`/search/issues?${query}`, path =>
            authed(token, 'read', t =>
              discover(
                search<{
                  items: RestIssue[];
                  total_count: number;
                  incomplete_results: boolean;
                }>('GET', path, t)
              )
            ).pipe(
              Effect.flatMap(page =>
                page.data.incomplete_results || page.data.total_count > 1000
                  ? Effect.fail(new TrackerError({ message: 'startup label search is incomplete' }))
                  : Effect.succeed([page.data.items, Option.fromNullishOr(page.next)] as const)
              )
            )
          )
        );
        return (yield* Effect.forEach(
          listed.filter(
            issue =>
              !issue.pull_request &&
              issue.state === 'open' &&
              readLabelNames(issue.labels).some(label => labels.includes(label))
          ),
          issue =>
            discover(
              Effect.gen(function* () {
                const marked = labels.filter(label => readLabelNames(issue.labels).includes(label));
                const key = JSON.stringify([issue.number, issue.updated_at, marked]);
                const kept = started.get(key);
                if (kept) return kept;
                const events = yield* all<RestEvent>(`${repo}/issues/${issue.number}/events?per_page=100`);
                const latest = marked.flatMap(label => {
                  const event = events.findLast(
                    e => (e.event === 'labeled' || e.event === 'unlabeled') && e.label?.name === label
                  );
                  return event?.event === 'labeled' ? [event] : [];
                });
                const found = (yield* Effect.forEach(latest, e => evented(issue, e, false))).flat();
                started.set(key, found);
                return found;
              })
            ),
          { concurrency: 4 }
        )).flat();
      });

    const readEvents = (cursor: string, projects?: readonly string[]) =>
      Effect.gen(function* () {
        const self = yield* me;
        const after = (at?: string | null): at is string => !!at && at > cursor;
        const atOrAfter = (at?: string | null): at is string => !!at && at >= cursor;
        const before = cursor && new Date(Date.parse(cursor) - 1000).toISOString();
        const recent = new Date(Date.now() - settledLookbackMs).toISOString();
        const settled = (at?: string | null): at is string => !!at && at >= before && at > recent;
        const from = before ? `since=${encodeURIComponent(before)}&` : '';
        const window = `${from}sort=updated&direction=asc&per_page=100`;
        const [comments, lined, events, open, closed, board] = yield* Effect.all(
          [
            all<RestComment>(`${repo}/issues/comments?${window}`),
            all<RestLineComment>(`${repo}/pulls/comments?${window}`),
            all<RestEvent>(`${repo}/issues/events?per_page=100`, page => after(page.at(-1)?.created_at)),
            all<RestPull>(`${repo}/pulls?state=open&per_page=100`),
            cursor
              ? all<RestPull>(`${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=100`, page =>
                  settled(page.at(-1)?.updated_at)
                )
              : Effect.succeed([]),
            projects ? columns : Effect.succeed([]),
          ],
          { concurrency: 'unbounded' }
        );
        const ours = (p: RestPull) => isOwnPull(p) && isAgentBranch(p.head.ref);
        const reviews = yield* Effect.forEach(
          [...open.filter(p => atOrAfter(p.updated_at)), ...closed.filter(p => ours(p) && settled(p.updated_at))],
          p =>
            Effect.map(all<RestReview>(`${repo}/pulls/${p.number}/reviews?per_page=100`), rs =>
              rs.map(r => ({ ...r, issue: p.number }))
            ),
          { concurrency: 4 }
        );

        const commits = yield* Effect.forEach(
          open.filter(p => ours(p) && atOrAfter(p.updated_at)),
          p =>
            Effect.map(all<RestCommit>(`${repo}/pulls/${p.number}/commits?per_page=100`), cs =>
              cs.map(c => ({ ...c, issue: p.number }))
            ),
          { concurrency: 4 }
        );

        const found: Event[] = [];
        for (const c of commits.flat()) {
          const at = c.commit.committer?.date ?? c.commit.author?.date;
          if (!after(at) || !c.author || login(c.author) === `${self}[bot]`) continue;
          const shown = yield* may(c.author);
          found.push(toCommitEvent(c.issue, c, at, shown, shown && !fork));
        }
        for (const c of comments)
          if (atOrAfter(lastAt(c))) found.push(yield* makeCommentEvent(numberIn(c.issue_url), c, self));
        for (const c of lined.map(submitted(reviews.flat())))
          if (atOrAfter(lastAt(c))) found.push(yield* makeCommentEvent(numberIn(c.pull_request_url), c, self));
        for (const r of reviews.flat())
          if (atOrAfter(r.submitted_at)) found.push(...(yield* reviewed(r.issue, r, self)));
        const merged = new Set(events.filter(e => e.event === 'merged').map(e => e.issue?.number));
        for (const e of events) {
          if (after(e.created_at) && e.issue) found.push(...(yield* evented(e.issue, e, merged.has(e.issue.number))));
        }
        found.push(
          ...board
            .filter(m => after(m.at))
            .map(m => ({ ...m, trusted: m.trusted || projects!.includes(m.field!.project) }))
        );
        return found.toSorted((a, b) => a.at.localeCompare(b.at));
      });

    const held = new Map<string, Set<string>>();
    const refuse = (message: string, moved?: true) =>
      new TrackerError({ status: 422, message, ...(moved && { moved }) });
    let repositoryId: string | undefined;
    const rewrite = (branch: string, before: string, after: string) =>
      Effect.gen(function* () {
        repositoryId ??= (yield* ghHead<{ node_id: string }>('GET', headRepo)).node_id;
        const result = yield* ghHead<{ data?: { updateRefs: unknown }; errors?: { message: string }[] }>(
          'POST',
          '/graphql',
          {
            query: 'mutation($input: UpdateRefsInput!) { updateRefs(input: $input) { clientMutationId } }',
            variables: {
              input: {
                repositoryId,
                refUpdates: [{ name: `refs/heads/${branch}`, beforeOid: before, afterOid: after, force: true }],
              },
            },
          },
          'push'
        );
        if (result.errors?.length || !result.data?.updateRefs) {
          const ref = yield* refPath(branch);
          const tip = yield* readTip(ref);
          if (tip !== before) return yield* refuse(`${branch} moved while its ref was updated`, true);
          return yield* new TrackerError({
            message: `GitHub updateRefs ${branch}: ${result.errors?.map(e => e.message).join('; ') ?? 'no update returned'}`,
          });
        }
      });

    const push = (work: Workspace, branch: string, message: string, onto?: string, merge?: true) =>
      Effect.gen(function* () {
        if (!isAgentBranch(branch)) return yield* refuse(`a push goes to a ${branchPrefix} branch`);
        const ref = yield* refPath(branch);
        const reported = held.get(branch) ?? new Set<string>();
        held.set(branch, reported);
        const last = yield* sendGit(work, 'readPublished', {});
        const parent = last?.sha ?? work.checkout.head ?? work.checkout.base;
        const tip = yield* readTip(ref);
        if (tip && tip !== parent)
          return yield* refuse(`${branch} is at ${tip}, the checkout builds on ${parent}`, true);
        const follow = last ? undefined : onto;
        const parents = follow ? (merge ? [parent, follow] : [follow]) : [parent];
        const { from, tree, held: left } = yield* sendGit(work, 'writePushTree', { from: last?.tree ?? parents[0]! });
        if (left.length && tree === from) return makePushResult(undefined, left, reported);
        let head = parent;
        if (tree !== from || follow) {
          if (tree !== from) yield* upload(work, from, tree);
          const commit = { message, tree, parents };
          head = (yield* gitData<{ sha: string }>('POST', 'commits', commit)).sha;
        }
        if (head === tip) {
          work.checkout.published = yield* sendGit(work, 'writePublished', { tree, head });
          return makePushResult(commitUrl(head), left, reported);
        }
        const force = !!follow && !merge;
        if (force && (yield* readTip(ref)) !== tip)
          return yield* refuse(`${branch} moved while the commit was built`, true);
        if (tip) {
          if (force) yield* rewrite(branch, tip, head);
          else yield* gitData('PATCH', `refs/${ref}`, { sha: head, force });
        } else yield* gitData('POST', 'refs', { ref: `refs/heads/${branch}`, sha: head });
        work.checkout.published = yield* sendGit(work, 'writePublished', { tree, head });
        return makePushResult(commitUrl(head), left, reported);
      });

    const upload = (work: Workspace, from: string, to: string) =>
      Effect.gen(function* () {
        const tree = yield* entries(work, from, to);
        const made = (yield* gitData<{ sha: string }>('POST', 'trees', { base_tree: from, tree })).sha;
        if (made !== to) return yield* new TrackerError({ message: `GitHub built tree ${made}, expected ${to}` });
      });

    const rebase = (work: Workspace, branch: string, from: string, onto: string, local?: string) =>
      Effect.gen(function* () {
        if (!isAgentBranch(branch)) return yield* refuse(`a rebase goes to a ${branchPrefix} branch`);
        const ref = yield* refPath(branch);
        const tip = yield* readTip(ref);
        if (!tip) return yield* refuse(`${branch} does not exist`);
        if (local && tip !== onto) return yield* refuse(`${branch} moved to ${tip}`, true);
        const { merges, commits } = yield* sendGit(work, 'readCommits', { from, to: local ?? tip });
        if (merges) return yield* refuse(`${branch} contains merge commits; rebase it by hand`);
        let head = onto;
        let tree = yield* sendGit(work, 'readSnapshot', { at: onto });
        const rewind = (to: string) =>
          Effect.tap(
            sendGit(work, 'writeRebasedTree', { tree: to }),
            Effect.sync(() => {
              delete work.checkout.published;
              work.checkout.head = onto;
            })
          );
        for (const { sha: commit, message } of commits) {
          const { to: next, files } = yield* sendGit(work, 'mergeTree', {
            onto: tree,
            head: `${commit}^{tree}`,
            base: `${commit}~1^{tree}`,
          }).pipe(Effect.mapError(e => refuse(e.message)));
          if (files.length > 0) {
            if (local) yield* rewind(next);
            return yield* refuse(`${commit.slice(0, 7)} on ${branch} conflicts with ${onto.slice(0, 7)}`);
          }
          if (next === tree) continue;
          if (local) {
            tree = next;
            continue;
          }
          yield* upload(work, tree, next);
          head = (yield* gitData<{ sha: string }>('POST', 'commits', { message, tree: next, parents: [head] })).sha;
          tree = next;
        }
        if (local) {
          yield* rewind(tree);
          return onto;
        }
        if ((yield* readTip(ref)) !== tip) return yield* refuse(`${branch} moved while it was rebased`, true);
        yield* rewrite(branch, tip, head);
        yield* sendGit(work, 'writeRebasedTree', { tree });
        work.checkout.published = yield* sendGit(work, 'writePublished', { tree, head });
        return head;
      });

    const entries = (work: Workspace, from: string, to: string) =>
      Effect.gen(function* () {
        const { changes, problems } = yield* sendGit(work, 'readChanges', { from, to });
        if (problems.length) return yield* refuse(`refused to push: ${problems.join('; ')}`);
        for (const { path, sha, content } of changes) {
          if (content === undefined) continue;
          const stored = yield* gitData<{ sha: string }>('POST', 'blobs', { content, encoding: 'base64' }).pipe(
            Effect.mapError(
              e => new TrackerError({ ...(e.status && { status: e.status }), message: `${path}: ${e.message}` })
            )
          );
          if (stored.sha !== sha)
            return yield* new TrackerError({ message: `GitHub stored ${path} as ${stored.sha}, expected ${sha}` });
        }
        return changes.map(({ path, mode, sha }) => ({ path, mode, type: 'blob' as const, sha }));
      });

    const stack = (number: number, base: string) =>
      Effect.gen(function* () {
        const open = (yield* all<RestPull>(`${repo}/pulls?state=open&per_page=100`)).filter(isOwnPull);
        const chain = [number];
        for (let below = open.find(o => o.head.ref === base); below && !chain.includes(below.number);) {
          chain.unshift(below.number);
          const on = below.base.ref;
          below = open.find(o => o.head.ref === on);
        }
        if (chain.length < 2) return;
        const stacks = <T>(method: string, path: string, body?: unknown) =>
          gh<T>(method, `${repo}/stacks${path}`, body, method === 'GET' ? 'read' : 'pull_request', '2026-03-10');
        yield* stacks('POST', '', { pull_requests: chain }).pipe(
          Effect.catchIf(
            e => e.status === 422,
            () =>
              Effect.gen(function* () {
                const found = yield* stacks<{ number: number }[]>('GET', `?pull_request=${chain.at(-2)}`);
                const parent = Array.isArray(found) ? found[0] : undefined;
                if (parent) yield* stacks('POST', `/${parent.number}/add`, { pull_requests: [number] });
              })
          ),
          Effect.catchIf(
            e => e.status === 404 || e.status === 422,
            () => Effect.void
          )
        );
      });

    const post = (path: string, body: string) =>
      Effect.map(gh<{ id: number; html_url: string }>('POST', `${repo}/${path}`, { body }, 'comment'), c => ({
        url: c.html_url,
        id: String(c.id),
      }));

    const writeField = (number: number, { project: where, field, value }: Extract<Proposal, { kind: 'field' }>) =>
      Effect.gen(function* () {
        const auth = yield* projectToken;
        const [login, board] = where.split('/');
        const found = yield* graphql<Board>(auth, boardQuery, {
          owner,
          name,
          issue: number,
          login,
          number: Number(board),
          field,
        });
        const project = found.repositoryOwner?.projectV2;
        if (!project) return yield* new TrackerError({ message: `no project ${where}` });
        const select = project.field;
        if (!select || !('options' in select))
          return yield* new TrackerError({ message: `project ${where} has no single-select ${field} field` });
        const option = select.options.find(o => o.name === value);
        if (value !== null && !option)
          return yield* new TrackerError({
            message: `project ${where} has no ${field} option ${value}; it has ${select.options.map(o => o.name).join(', ')}`,
          });
        const added = yield* graphql<{ addProjectV2ItemById: { item: { id: string } } }>(auth, addItemMutation, {
          project: project.id,
          content: found.repository.issue.id,
        });
        const item = { project: project.id, item: added.addProjectV2ItemById.item.id, field: select.id };
        yield* option
          ? graphql(auth, setFieldMutation, { ...item, option: option.id })
          : graphql(auth, clearFieldMutation, item);
      }).pipe(
        Effect.mapError(e =>
          /INSUFFICIENT_SCOPES|^no token$/.test(e.message)
            ? new TrackerError({
                message: `Writing project fields needs a GitHub token with the project scope: run \`gh auth refresh -s project\`, or set AGENTGRAPH_PROJECT_TOKEN. (${e.message})`,
              })
            : e
        )
      );

    const act = (
      number: number,
      p: Proposal,
      work?: Workspace
    ): Effect.Effect<Partial<Omit<Applied, 'proposal'>>, TrackerError> => {
      switch (p.kind) {
        case 'comment':
          return post(
            p.under === undefined ? `issues/${number}/comments` : `pulls/${number}/comments/${p.under}/replies`,
            p.body
          );
        case 'ask':
          return post(`issues/${number}/comments`, p.question);
        case 'react': {
          const on =
            p.comment === undefined ? `issues/${number}` : `${p.review ? 'pulls' : 'issues'}/comments/${p.comment}`;
          return Effect.map(
            gh<{ id: number }>('POST', `${repo}/${on}/reactions`, { content: 'eyes' }, 'comment'),
            r => ({ id: String(r.id) })
          );
        }
        case 'field':
          return Effect.as(writeField(number, p), {});
        case 'back':
        case 'run':
        case 'tell':
          return Effect.succeed({});
        case 'label':
          return Effect.gen(function* () {
            if (p.add?.length) yield* gh('POST', `${repo}/issues/${number}/labels`, { labels: p.add }, 'comment');
            for (const name of p.remove ?? [])
              yield* missing(
                gh('DELETE', `${repo}/issues/${number}/labels/${encodeURIComponent(name)}`, undefined, 'comment')
              );
            return {};
          });
        case 'push':
          if (work === undefined) return Effect.fail(refuse('push needs a checkout'));
          return push(work, p.branch, p.message, p.onto, p.merge);
        case 'rebase':
          if (work === undefined) return Effect.fail(refuse('rebase needs a checkout'));
          return Effect.map(rebase(work, p.branch, p.from, p.onto, p.head), head => ({
            url: commitUrl(head),
          }));
        case 'pull_request':
          return Effect.gen(function* () {
            if (!isAgentBranch(p.branch)) return yield* refuse(`a pull request goes from a ${branchPrefix} branch`);
            type Made = { number: number; html_url: string };
            const left = [...(held.get(p.branch) ?? [])];
            const note = left.length
              ? `\n\nNot pushed: ${left.map(f => `\`${f}\``).join(', ')}. agentgraph does not push files under \`.github/\` (GitHub needs the app's Workflows permission for workflow files, and they run with the repo's secrets), so a maintainer pushes them to \`${p.branch}\`.`
              : '';
            const quote = (text: string) => (fork ? quoteRefs(text, app.repo) : text);
            const body = {
              title: quote(p.title),
              head: p.branch,
              base: p.base,
              body: quote(p.body) + note,
              ...(fork && { draft: true }),
            };
            const made = yield* ghHead<Made>('POST', `${headRepo}/pulls`, body, 'pull_request').pipe(
              Effect.catchIf(
                e => e.status === 422,
                e =>
                  Effect.flatMap(
                    ghHead<(Made & { body?: string | null })[]>(
                      'GET',
                      `${headRepo}/pulls?${new URLSearchParams({ state: 'open', head: `${headOwner}:${p.branch}` })}`
                    ),
                    ([open]) =>
                      open
                        ? ghHead<Made>(
                            'PATCH',
                            `${headRepo}/pulls/${open.number}`,
                            {
                              title: body.title,
                              base: p.base,
                              body: makeBodyWithStatus(body.body, getStatusHeader(open.body ?? '')),
                            },
                            'pull_request'
                          )
                        : Effect.fail(e)
                  )
              )
            );
            if (!fork)
              yield* stack(made.number, p.base).pipe(
                Effect.catch(e => Effect.logWarning(`stack for #${made.number}`, e))
              );
            return { url: made.html_url };
          });
        case 'merge':
          return Effect.as(gh('PUT', `${repo}/pulls/${p.number}/merge`, { sha: p.head }, 'merge'), {});
        case 'issue':
          return Effect.gen(function* () {
            const milestone =
              p.milestone === undefined
                ? undefined
                : (yield* all<{ number: number; title: string }>(`${repo}/milestones?state=all&per_page=100`)).find(
                    m => m.title === p.milestone
                  )?.number;
            if (p.milestone !== undefined && milestone === undefined)
              return yield* Effect.fail(new TrackerError({ message: `no milestone ${p.milestone}` }));
            const fields = {
              title: p.title,
              body: p.body,
              ...(p.labels?.length && { labels: p.labels }),
              ...(milestone !== undefined && { milestone }),
            };
            const made = yield* gh<{ id: number; number: number; html_url: string }>(
              'POST',
              `${repo}/issues`,
              fields,
              'issue'
            );
            const reason = p.parent === undefined ? undefined : yield* linkParent(p.parent, made);
            return { url: made.html_url, id: String(made.number), ...(reason && { reason }) };
          });
      }
    };

    const repairParent = (parent: number, child: { id: number; number: number }, refusal?: Applied) =>
      Effect.gen(function* () {
        const found = yield* Effect.result(readParent(child.number));
        if (Result.isFailure(found)) return `could not check the parent of #${child.number}: ${found.failure.message}`;
        const linked = found.success;
        const where = linked && linked.repository_url.slice(`${api}/repos/`.length);
        if (linked)
          return where === app.repo && linked.number === parent
            ? undefined
            : `#${child.number} stays under ${where}#${linked.number}, not #${parent}`;
        return refusal ? refusal.reason : yield* linkParent(parent, child);
      });

    const refused = new Set<number>();
    const refuseOnFork = (proposal: Proposal): Applied | undefined =>
      !fork
        ? undefined
        : unsent.has(proposal.kind)
          ? { proposal, ok: true, reason: `not sent: ${app.repo} takes only pull requests` }
          : proposal.kind === 'merge' || proposal.kind === 'issue'
            ? { proposal, ok: false, reason: `${app.repo} takes only pull requests, no ${proposal.kind}` }
            : undefined;

    const writes = {
      write: (
        { proposal, link, checkout }: ProposalWrite,
        host: SubjectBinding & Partial<Pick<RequestHost, 'call'>>
      ) => {
        const refusal = refuseOnFork(proposal);
        if (refusal) return Effect.succeed(refusal);
        const { posted, at } = makePostableProposal(proposal, link, studio);
        const work = checkout && host.call && { checkout, call: host.call };
        return Effect.map(act(Number(host.subject.id), posted, work), (done): Applied => ({
          proposal,
          ok: true,
          ...done,
          ...(at && { at }),
        })).pipe(
          Effect.catchIf(
            e => e.status !== undefined && refusals.has(e.status),
            e => Effect.succeed<Applied>({ proposal, ok: false, reason: e.message, ...(e.moved && { moved: e.moved }) })
          ),
          Effect.map(a => ({ ...a, ...(checkout && { checkout: Struct.pick(checkout, ['head', 'published']) }) }))
        );
      },
      findWrite: ({ proposal: p }: Rpc.Payload<typeof FindWrite>, { subject, operation }: SubjectBinding) => {
        type Posted = { id: number; number: number; html_url: string; body?: string | null };
        const find = (posts: Posted[]) => posts.find(c => isPostedBy(c.body ?? '', operation));
        if (p.kind === 'issue')
          return Effect.gen(function* () {
            const post = find(
              yield* all<Posted>(
                `${repo}/issues?state=all&sort=created&direction=desc&per_page=100`,
                page => !find(page)
              )
            );
            if (!post) return undefined;
            const reason = p.parent === undefined ? undefined : yield* repairParent(p.parent, post, refuseOnFork(p));
            return { proposal: p, ok: true, url: post.html_url, id: String(post.number), ...(reason && { reason }) };
          });
        if (p.kind !== 'comment') return Effect.succeed(undefined);
        const thread = p.under === undefined ? `issues/${subject.id}` : `pulls/${subject.id}`;
        return Effect.map(all<Posted>(`${repo}/${thread}/comments?per_page=100`), c => {
          const post = find(c);
          return post && { proposal: p, ok: true, url: post.html_url, id: String(post.id) };
        });
      },
      setStatus: ({ to, names }: Rpc.Payload<typeof SetStatus>, { subject }: SubjectBinding) =>
        fork ? Effect.void : Effect.asVoid(act(Number(subject.id), makeStatusLabel(to, names))),
      setHeader: ({ header, runs }: Rpc.Payload<typeof SetHeader>, { subject }: SubjectBinding) => {
        const number = Number(subject.id);
        return Effect.gen(function* () {
          if (fork || refused.has(number)) return;
          const { body } = yield* gh<{ body?: string | null }>('GET', `${repo}/issues/${number}`);
          const kept = runs
            ? formatSealedRuns(runs, number, yield* sealer)
            : sealedRuns.exec(getStatusHeader(body ?? ''))?.[0];
          const next = makeBodyWithStatus(body ?? '', [header, kept].filter(Boolean).join('\n'));
          if (next !== (body ?? '')) yield* gh('PATCH', `${repo}/issues/${number}`, { body: next }, 'comment');
        }).pipe(
          Effect.catchIf(
            e => e.status === 403 || (e.status !== undefined && refusals.has(e.status)),
            e => {
              if (e.status !== 422) refused.add(number);
              return Effect.logWarning(`cannot edit the body of #${number}; its status header stays as it is`, e);
            }
          )
        );
      },
    };

    const reads = {
      pass: <A>(read: () => Promise<A>) => subjects.run(new Map(), read),
      base: Effect.map(gh<{ default_branch: string }>('GET', repo), r => r.default_branch),
      find: ({ query, limit, ...filter }: SubjectFilter) =>
        query === undefined ? issues(filter) : searchIssues(query, { ...filter, ...(limit && { limit }) }),
      issue,
      readEvents,
      readStarts,
      restore: fork
        ? Effect.succeed([])
        : Effect.zipWith(all<RestIssue>(`${repo}/issues?state=open&per_page=100`), sealer, (listed, seal) =>
            listed.flatMap(i => readSealedRuns(i, seal))
          ),
    };
    return { reads, writes };
  }
};

export const readInstallationReach = (app: { repo: string; id: string; key: Redacted.Redacted }, fetch?: Fetch) =>
  Effect.gen(function* () {
    const request = requester(fetch);
    const token = yield* appToken(app, request)('repos');
    const { data } = yield* request<{ repositories: { full_name: string }[] }>(
      'GET',
      '/installation/repositories?per_page=100',
      token
    );
    const repos = data.repositories.map(r => r.full_name);
    const lines: string[] = [];
    const extra = repos.filter(r => r !== app.repo);
    if (extra.length > 0) {
      lines.push(`The installation reaches ${extra.length} repo(s) besides ${app.repo}: ${extra.join(', ')}`);
      lines.push('  Narrow it at https://github.com/settings/installations');
    }
    return lines;
  });

const tokens = new Map<string, { token: AppToken; fork?: { repo: string; token: AppToken } }>();
const readers = new Map<string, ReturnType<typeof makeGithub>>();

const makeUserToken = (set?: Redacted.Redacted): AppToken => {
  let kept: string | undefined;
  return (_, refused) =>
    set
      ? Effect.succeed(Redacted.value(set))
      : kept && kept !== refused
        ? Effect.succeed(kept)
        : Effect.map(readProjectToken, t => (kept = t));
};

export const makeGitAuth = (token: string) => ({
  url: 'https://github.com/',
  header: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`,
});

const ownEnv = [
  'AGENTGRAPH_APP_ID',
  'AGENTGRAPH_APP_KEY',
  'AGENTGRAPH_APP_WEBHOOK_SECRET',
  'AGENTGRAPH_FORK',
  'AGENTGRAPH_PROJECT_TOKEN',
];
const texts = new Map<string, string>();

// UNEXPECTED: a key handed over on a pipe such as /dev/fd/3 reads empty the second time.
const readOnce = (file: string) => {
  const path = file.replace(/^~(?=\/|$)/, homedir());
  if (!texts.has(path)) texts.set(path, readFileSync(path, 'utf8'));
  return texts.get(path)!;
};

const appFiles = new Map<string, string>();
type AppHost = Pick<RequestHost, 'repo' | 'tracker'> & Partial<Pick<RequestHost, 'env'> & Pick<PluginHost, 'data'>>;
const readAppFile = ({ data, env }: AppHost) =>
  env?.AGENTGRAPH_APP_ENV
    ? Redacted.value(env.AGENTGRAPH_APP_ENV)
    : data
      ? appFiles.get(makePluginFiles(data, 'github').dir)
      : undefined;

const readOwnEnv = (file = process.env.AGENTGRAPH_APP_ENV) => {
  const vars = file ? parseEnv(readOnce(file)) : {};
  return Object.fromEntries(
    ownEnv.flatMap(name => {
      const path = vars[`${name}_FILE`];
      const fallback = process.env[`${name}_FILE`];
      const value = vars[name] || (path && readOnce(path)) || process.env[name] || (fallback && readOnce(fallback));
      return value ? [[name, Redacted.make(value)]] : [];
    })
  );
};

const readApp = (host: AppHost) => {
  const { repo } = host;
  const {
    AGENTGRAPH_APP_ID: id,
    AGENTGRAPH_APP_KEY: key,
    AGENTGRAPH_FORK: forkName,
    AGENTGRAPH_PROJECT_TOKEN: user,
  } = readOwnEnv(readAppFile(host));
  if (!repo) throw new Error('the github tracker needs a repository');
  if (!id || !key) throw new Error('the github tracker needs AGENTGRAPH_APP_ID and AGENTGRAPH_APP_KEY');
  const fork = forkName && Redacted.value(forkName).trim();
  if (fork && !/^[\w.-]+\/[\w.-]+$/.test(fork)) throw new Error('AGENTGRAPH_FORK names a repository as owner/name');
  const app = { repo, id: Redacted.value(id), key };
  const named = getSha(JSON.stringify([repo, fork, app.id, Redacted.value(key), user && Redacted.value(user)]));
  const made =
    tokens.get(named) ??
    (fork
      ? {
          token: makeUserToken(user),
          fork: { repo: fork, token: appToken({ ...app, repo: fork }, requester()) },
        }
      : { token: appToken(app, requester()) });
  tokens.set(named, made);
  return { app, named, user, ...made };
};

const readGithub = (host: AppHost) => {
  const { app, named, user, token, fork } = readApp(host);
  const { trust, studio } = host.tracker ?? {};
  const cached = JSON.stringify([named, trust, studio]);
  const made =
    readers.get(cached) ??
    makeGithub(
      app,
      { token, trust, ...(studio && { studio }), ...(fork && { fork }) },
      user ? Effect.succeed(Redacted.value(user)) : readProjectToken
    );
  readers.set(cached, made);
  return made;
};

const slugs = new Map<string, Promise<string>>();
const readAppLogin = (app: Parameters<typeof readAppSlug>[0]) => {
  const slug =
    slugs.get(app.id) ??
    Effect.runPromise(readAppSlug(app, requester())).catch((e: unknown) => {
      slugs.delete(app.id);
      throw e;
    });
  slugs.set(app.id, slug);
  return slug;
};

const sealedRuns = /^<!-- agentgraph runs (\w+) (\[.*\]) -->$/m;

const sealRuns = (text: string, key: Redacted.Redacted) =>
  createHmac('sha256', Redacted.value(key)).update(text).digest('hex');

type Seal = (n: number, text: string) => string;

const formatSealedRuns = (runs: readonly (typeof Checkpoint.Type)[], n: number, seal: Seal) => {
  const text = JSON.stringify(runs).replaceAll('--', '\\u002d\\u002d');
  return runs.length ? `<!-- agentgraph runs ${seal(n, text)} ${text} -->` : '';
};

const isEnded = (status: string) => status === 'done' || status === 'stopped';

const readSealedRuns = ({ number, body, labels }: RestIssue, seal: Seal) => {
  const [, sealed, text] = sealedRuns.exec(getStatusHeader(body ?? '')) ?? [];
  const ended = readLabelNames(labels).some(l => l.startsWith(labelPrefix) && isEnded(l.slice(labelPrefix.length)));
  return text && sealed === seal(number, text)
    ? parseJson(Schema.Array(JsonValue), text, 'the run records in the status block').filter(
        (r): r is typeof Checkpoint.Type =>
          Schema.is(Checkpoint)(r) && r.subject.id === String(number) && (!ended || isEnded(r.status))
      )
    : [];
};

const pullsPath = 'pulls.json';

const readPulls = async (dir: string): Promise<Record<number, number>> =>
  JSON.parse((await readFileUnder(dir, pullsPath)) ?? '{}');

const writeIssue = (host: AppHost) => (issue: number, proposal: Proposal) =>
  Effect.runPromise(
    readGithub(host).writes.write(
      { proposal },
      { subject: { plugin: 'github', id: String(issue) }, operation: randomUUID() }
    )
  );

const writePullLink = (dir: string, proposal: Proposal, applied: Applied, issue: string) =>
  applied.ok && applied.url && proposal.kind === 'pull_request'
    ? Effect.tryPromise(async () =>
        writeFileUnder(
          dir,
          pullsPath,
          JSON.stringify({ ...(await readPulls(dir)), [applied.url!.split('/').at(-1)!]: Number(issue) })
        )
      ).pipe(Effect.catch(e => Effect.logWarning(`pull link for #${issue}`, e)))
    : Effect.void;

const makeIssueTarget = (n: number) => ({ subject: { plugin: 'github', id: String(n) }, operation: '' });

const openStatus = (i: AppHost, dir?: string): StatusTracker => {
  const { reads, writes } = readGithub(i);
  const studio = process.env.AGENTGRAPH_STUDIO_URL;
  return {
    read: reads.issue,
    find: reads.find,
    setStatus: (n, payload) => writes.setStatus(payload, makeIssueTarget(n)),
    setHeader: (n, payload) => writes.setHeader(payload, makeIssueTarget(n)),
    findWrite: (n, proposal, operation) => writes.findWrite({ proposal }, { ...makeIssueTarget(n), operation }),
    write: (n, proposal, link) =>
      Effect.gen(function* () {
        const at = { ...makeIssueTarget(n), operation: link.operation };
        if (yield* writes.findWrite({ proposal }, at)) return undefined;
        const applied = yield* writes.write({ proposal, link }, at);
        if (dir) yield* writePullLink(dir, proposal, applied, String(n));
        return applied;
      }),
    ...(studio && { studio }),
  };
};

export const github = ({
  listen,
  debounce = '30 seconds',
}: { listen?: { port: number; host?: string }; debounce?: Duration.Input } = {}) => {
  let served: readonly { name: string; repo: string }[] = [];
  let poke = (_: string) => {};
  let webhook: (Awaited<ReturnType<typeof startGithubWebhook>> & { identity: string }) | undefined;
  const pickHeld = async (dir: string, found: readonly Event[], pullsDir = dir) => {
    const pulls = await readPulls(pullsDir);
    return pickReadyEvents(dir, found, { debounceMs: Duration.toMillis(debounce), group: n => pulls[n] ?? n });
  };
  const openWebhook = async (instances: readonly AppHost[], log: (line: string) => void) => {
    if (!listen) return;
    const apps = instances.map(i => {
      const {
        AGENTGRAPH_APP_ID: id,
        AGENTGRAPH_APP_KEY: key,
        AGENTGRAPH_APP_WEBHOOK_SECRET: secret,
      } = readOwnEnv(readAppFile(i));
      if (!id || !key || !secret)
        throw new Error('github listen needs AGENTGRAPH_APP_ID, AGENTGRAPH_APP_KEY and AGENTGRAPH_APP_WEBHOOK_SECRET');
      const app = { id: Redacted.value(id), key };
      return { app, secret, identity: getSha(JSON.stringify([app.id, Redacted.value(secret)])) };
    });
    const { app, secret, identity } = apps[0]!;
    if (apps.some(a => a.identity !== identity))
      throw new Error('one github webhook listener needs the same App and webhook secret for every instance');
    if (webhook?.identity === identity) return;
    await webhook?.stop();
    webhook = undefined;
    webhook = {
      identity,
      ...(await startGithubWebhook(
        { ...listen, secret },
        { readInstances: async () => served, log },
        { poke: name => poke(name), readAppLogin: () => readAppLogin(app) }
      )),
    };
  };
  return definePlugin({
    name: 'github',
    env: ['AGENTGRAPH_APP_ENV'],
    keys: {
      ...reviewTriggers,
      closed: closedTrigger,
      github: {
        at: ['settings', 'workflow', 'step'],
        schema: TrackerKey,
      },
    },
    tools: makeOutcomeTools({ plugin: 'github', open: openStatus }),
    hooks: {
      'session.checked': (input, host) => readCheckoutWait(input, host, repo => openStatus({ ...host, repo })),
      'drafts.freeze': (input, { call, files, log, claim }) =>
        takeOutcomeDrafts(input, { plugin: 'github', call, files, log, claim, open: openStatus }),
      'status.changed': async (change, { call, files, log, claim }) => {
        const key = await readTrackerKey('github', change.run, claim);
        const open = (i: AppHost) => openStatus(i, files.dir);
        return writeIssueStatus(change, { plugin: 'github', call, files, log, open, settings: key });
      },
      'instances.changed': async ({ instances }, { call, files, log }) => {
        const restores: (() => Promise<void>)[] = [];
        const open = instances.map(i => {
          const dir = join(files.dir, i.name);
          const starts = {
            call,
            log,
            instance: i,
            write: writeIssue(i),
            read: (n: number) => Effect.runPromise(readGithub(i).reads.issue(n)),
            self: async () => `${await readAppLogin(readApp(i).app)}[bot]`,
          };
          let kept: Promise<readonly (typeof Checkpoint.Type)[]> | undefined;
          const readKept = () => (kept ??= Effect.runPromise(readGithub(i).reads.restore));
          restores.push(makeRestorer(starts, readKept));
          const restore = makeRestorer(starts, () => Effect.runPromise(readGithub(i).reads.restore));
          let discoveryAt = 0;
          let discoveryDelay = 60_000;
          const read = (since: string) =>
            readGithub(i).reads.pass(async () => {
              try {
                await restore();
                const found = await Effect.runPromise(readGithub(i).reads.readEvents(since, findTriggerProjects(i.on)));
                const pending =
                  Date.now() < discoveryAt
                    ? undefined
                    : await Effect.runPromise(readGithub(i).reads.readStarts(i.on)).catch((e: Error) => {
                        log(`${i.name} startup label discovery: ${e.message}`);
                        discoveryAt = Date.now() + discoveryDelay;
                        discoveryDelay = Math.min(discoveryDelay * 2, 15 * 60_000);
                      });
                const events = await pickHeld(dir, [...(pending ?? []), ...found], files.dir);
                const targetDir = makePluginFiles(i.data, 'github').dir;
                await takeStartEvents(starts, events, { dir, since, targetDir });
                await runThreadNotices(targetDir, i.name, openStatus(i), call);
                if (pending) discoveryAt = Infinity;
              } finally {
                await writeWantedLabels(dir, openStatus(i));
              }
            });
          const from = async () =>
            [
              ...(await call(engine.listRuns, { instance: i.name, live: true })),
              ...(await readKept().catch((e: Error) => {
                log(`${i.name} restore: ${e.message}`);
                return [];
              })),
            ]
              .filter(r => r.status === 'running' || r.status === 'waiting')
              .map(r => r.started)
              .toSorted()[0];
          return [dir, () => ({ read, from, everyMs: i.every * 60_000 })] as const;
        });
        if (instances.length) await openWebhook(instances, log);
        else {
          await webhook?.stop();
          webhook = undefined;
        }
        served = instances;
        for (const restore of restores) await restore();
        const polled = await pollEach(files.dir, new Map(open));
        poke = name => polled.poke(join(files.dir, name));
        return { due: polled.due };
      },
    },
    handlers: {
      ...makeHandler(setField, async (field, { subject, write }) => {
        if (!subject || !write) throw new Refused({ reason: `field ${field.field} needs an issue` });
        const applied = await write(Number(subject.id), { kind: 'field', ...field });
        if (!applied.ok)
          throw new Refused({ reason: `field ${field.field}: ${applied.reason ?? 'GitHub refused it'}` });
      }),
      ...makeSubjectHandlers({
        read: (_, host) => readGithub(host).reads.issue(readIssueNumber(host.subject)),
        find: (filter, host) => readGithub(host).reads.find(filter),
        events: ({ cursor, on }, host) =>
          Effect.flatMap(readGithub(host).reads.readEvents(cursor, findTriggerProjects(on)), found =>
            Effect.tryPromise({
              try: () => pickHeld(host.files.dir, found),
              catch: e => new TrackerError({ message: `held events: ${String(e)}` }),
            })
          ),
        base: (_, host) => readGithub(host).reads.base,
        write: (payload, host) =>
          Effect.tap(readGithub(host).writes.write(payload, host), a =>
            writePullLink(host.files.dir, payload.proposal, a, host.subject.id)
          ),
        findWrite: (payload, host) => readGithub(host).writes.findWrite(payload, host),
        setStatus: (payload, host) => readGithub(host).writes.setStatus(payload, host),
        setHeader: (payload, host) => readGithub(host).writes.setHeader(payload, host),
        status: ({ run }, { call }) =>
          Effect.tryPromise({
            try: () => readIssueStatus(run, { plugin: 'github', call, open: openStatus }),
            catch: e => new TrackerError({ message: `status of run ${run.id}: ${String(e)}` }),
          }),
        tracker: (_, host) => {
          const { app, fork } = readApp(host);
          const file = readAppFile(host);
          if (file) appFiles.set(host.files.dir, file);
          else appFiles.delete(host.files.dir);
          return Effect.succeed({
            origin: `https://github.com/${app.repo}.git`,
            ...(fork && { push: `https://github.com/${fork.repo}.git` }),
            links: true as const,
          });
        },
        token: (_, host) => Effect.map(readApp(host).token('read'), makeGitAuth),
        notes: (_, host) => {
          const { app, fork } = readApp(host);
          return readInstallationReach({ ...app, repo: fork?.repo ?? app.repo });
        },
      }),
    },
  });
};
export { findLinkedRun, type Located } from './github/locate.ts';
