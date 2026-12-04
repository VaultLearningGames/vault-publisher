import { beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Readable } from 'node:stream';
import { createApp } from '../src/app.ts';
import { parseSupportUrl } from '../src/config.ts';
import type { GitHubIdentity, Verifier } from '../src/auth.ts';
import { Db, studioWebsite } from '../src/db.ts';
import { STUDIO_PERMISSIONS, VAULT_PERMISSIONS, type VaultPermission } from '../src/permissions.ts';
import type { ObjectHeaders } from '../src/paths.ts';
import { stagingProductionUrl } from '../src/portal/routes.ts';
import { signSession } from '../src/portal/session.ts';
import { browseKeys, type Storage } from '../src/storage.ts';

class FakeStorage implements Storage {
  objects = new Map<string, number>();
  data = new Map<string, Uint8Array>();
  async presignPut(key: string) { return `https://r2.test/${key}`; }
  async list(prefix: string) { return [...this.objects].filter(([k]) => k.startsWith(prefix)).map(([key, size]) => ({ key, size })); }
  async browse(prefix: string) { return browseKeys(this.objects, prefix); }
  async copy(src: string, dst: string, headers: ObjectHeaders) {
    if (!this.objects.has(src)) throw new Error(`no such key ${src}`);
    await this.put(dst, this.data.get(src) ?? new Uint8Array(this.objects.get(src)!), this.objects.get(src)!, headers);
  }
  async deleteKeys(keys: string[]) { for (const k of keys) this.objects.delete(k); }
  async get(key: string) { return this.data.get(key) ?? new Uint8Array(this.objects.get(key)!); }
  async put(key: string, body: Readable | Uint8Array, size: number, _h: ObjectHeaders) {
    this.objects.set(key, size);
    this.data.set(key, body instanceof Uint8Array ? body : new Uint8Array(Buffer.concat(await (body as Readable).toArray())));
  }
}

const SECRET = 'test-session-secret';
const wake: GitHubIdentity = { owner: 'fielddaylab', ownerId: '1881825', repository: 'fielddaylab/wake', repositoryId: '100', ref: 'refs/tags/v1.0', sha: 'abc1234', actor: 'dev', eventName: 'push' };
const identities: Record<string, GitHubIdentity> = { wake };
const verifier: Verifier = { async github(t) { if (!identities[t]) throw new Error('bad'); return identities[t]; }, async google() { throw new Error('no'); } };

let db: Db, staging: FakeStorage, prod: FakeStorage, app: ReturnType<typeof createApp>;
beforeEach(async () => {
  db = new Db(':memory:');
  db.syncStudios([{ slug: 'fieldday', name: 'Field Day Lab', github_owner: 'fielddaylab', github_owner_id: '1881825' },
    { slug: 'ucalgary', name: 'University of Calgary', github_owner: '', github_owner_id: 'vault:ucalgary' }]);
  staging = new FakeStorage(); prod = new FakeStorage();
  app = createApp({
    db, staging, production: prod, verifier,
    stagingPublicUrl: 'https://stg.test', prodPublicUrl: 'https://prod.test',
    adminRepository: 'VaultLearningGames/vault-publisher', adminEnvironment: 'production',
    previewRetentionDays: 90, taskInvokerEmail: 'x@y',
    portal: {
      baseUrl: 'https://portal.test', sessionSecret: SECRET, vaultAdmins: ['boss'],
      oauth: {
        authorizeUrl: (state, redirect) => `https://github.test/authorize?state=${state}&redirect_uri=${redirect}`,
        exchange: async (code) => ({ github_id: `id-${code}`, login: code, name: code.toUpperCase(), avatar_url: null }),
      },
    },
  });
  // Publish tag v1.0 of aqualab to staging through the normal CI path.
  for (const tag of ['v1.0', 'v1.1']) {
    identities.wake = { ...wake, ref: `refs/tags/${tag}` };
    const start = await app.request('/v1/previews', { method: 'POST', headers: { Authorization: 'Bearer wake', 'Content-Type': 'application/json' }, body: JSON.stringify({ game: 'aqualab', files: [{ path: 'index.html', size: 5 }] }) });
    const j = (await start.json()) as any;
    staging.objects.set(`fieldday/aqualab/${tag}/index.html`, 5);
    await app.request(`/v1/previews/${j.upload_id}/finalize`, { method: 'POST', headers: { Authorization: 'Bearer wake' } });
  }
});

// vaultRole: an old role (permissions.ts maps it) or the Vault permissions themselves.
function as(login: string, vaultRole: 'none' | 'release_manager' | 'admin' | VaultPermission[] = 'none', studioRole?: 'viewer' | 'maintainer' | 'admin') {
  const u = db.upsertUser({ github_id: `id-${login}`, login, name: null, avatar_url: null });
  if (Array.isArray(vaultRole)) db.setVaultPermissions(login, vaultRole, 'test');
  else db.setVaultRole(u.id, vaultRole);
  if (studioRole) db.setMembership(db.studioBySlug('fieldday')!.id, login, studioRole, 'test');
  const cookie = `vault_session=${signSession(u.id, SECRET)}`;
  return {
    get: (path: string) => app.request(path, { headers: { Cookie: cookie } }),
    post: (path: string, body: unknown = {}, extra: Record<string, string> = { 'X-Requested-With': 'vault-portal' }) =>
      app.request(path, { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json', ...extra }, body: JSON.stringify(body) }),
  };
}
const G = '/portal/api/s/fieldday/g/aqualab';

describe('sign-in', () => {
  test('pages redirect to sign-in when signed out', async () => {
    const r = await app.request('/s/fieldday');
    assert.equal(r.status, 302);
    assert.equal(r.headers.get('location'), '/login?next=%2Fs%2Ffieldday');
  });

  test('GitHub sign-in sets a session and bootstraps Vault admins', async () => {
    const start = await app.request('/auth/github?next=/vault');
    const state = new URL(start.headers.get('location')!).searchParams.get('state')!;
    const cookie = start.headers.get('set-cookie')!.split(';')[0];
    const cb = await app.request(`/auth/callback?code=boss&state=${state}`, { headers: { Cookie: cookie } });
    assert.equal(cb.status, 302);
    assert.equal(cb.headers.get('location'), '/vault');
    assert.match(cb.headers.get('set-cookie')!, /vault_session=.*HttpOnly.*Secure/i);
    const boss = db.users().find((u) => u.login === 'boss')!;
    assert.equal(boss.vault_role, 'admin');
  });

  test('a wrong OAuth state is refused', async () => {
    const r = await app.request('/auth/callback?code=boss&state=nope', { headers: { Cookie: 'vault_oauth=real|/' } });
    assert.match(r.headers.get('location')!, /^\/login\?error=/);
    assert.equal(db.users().length, 0);
  });

  test('a tampered session cookie is ignored', async () => {
    const r = await app.request('/s/fieldday', { headers: { Cookie: 'vault_session=eyJ1aWQiOjF9.forged' } });
    assert.equal(r.status, 302);
  });
});

describe('“Need support?”', () => {
  const SLACK = 'https://join.slack.com/t/opengamedata/shared_invite/zt-21befx5si-cTwbmJgEAJzKUg_23uQi2w';
  const link = (url: string) => new RegExp(`<a href="${url.replace(/[.?/]/g, '\\$&')}" target="_blank" rel="noopener"[^>]*>`);

  test('the Slack invitation and its channel, on the sign-in page and in every signed-in page’s sidebar', async () => {
    const login = await (await app.request('/login')).text();
    assert.match(login, link(SLACK));
    assert.match(login, /Need support\?[^]*#vault-game-publishing-support/);
    // Everyone signed in, whatever they can see: a viewer, Vault staff, someone with no studio yet, and a refusal.
    for (const [who, path] of [[as('vera', 'none', 'viewer'), '/s/fieldday'], [as('boss', 'admin'), '/vault/people'], [as('nobody'), '/'], [as('vera', 'none', 'viewer'), '/vault']] as const) {
      const page = await (await who.get(path)).text();
      const foot = page.slice(page.indexOf('class="side-foot"'), page.indexOf('</aside>'));
      assert.match(foot, link(SLACK), path);
      assert.match(foot, />Need support\? ↗<\/a>[^]*<b>#vault-game-publishing-support<\/b> channel/, path);
    }
  });

  test('SUPPORT_URL replaces the link; unset or empty is the default; anything that isn’t a link hides it', async () => {
    assert.equal(parseSupportUrl(undefined), SLACK);
    assert.equal(parseSupportUrl(' '), SLACK, 'the deploy passes a variable that isn’t set as empty');
    assert.equal(parseSupportUrl(' https://help.example.org/vault '), 'https://help.example.org/vault');
    for (const off of ['none', 'off', 'javascript:alert(1)']) assert.equal(parseSupportUrl(off), '', off);

    const portal = { baseUrl: 'https://portal.test', sessionSecret: SECRET, vaultAdmins: ['boss'] };
    const base = { db, staging, production: prod, verifier, stagingPublicUrl: 'https://stg.test', prodPublicUrl: 'https://prod.test',
      adminRepository: 'VaultLearningGames/vault-publisher', adminEnvironment: 'production', previewRetentionDays: 90, taskInvokerEmail: 'x@y' };
    app = createApp({ ...base, portal: { ...portal, supportUrl: 'https://help.example.org/vault' } });
    for (const page of [await (await app.request('/login')).text(), await (await as('vera', 'none', 'viewer').get('/s/fieldday')).text()]) {
      assert.match(page, link('https://help.example.org/vault'));
      assert.ok(!page.includes(SLACK));
    }
    app = createApp({ ...base, portal: { ...portal, supportUrl: '' } });
    for (const page of [await (await app.request('/login')).text(), await (await as('vera', 'none', 'viewer').get('/s/fieldday')).text()]) {
      assert.doesNotMatch(page, /Need support|slack\.com|class="support"/);
    }
  });
});

describe('the staging banner', () => {
  const base = () => ({ db, staging, production: prod, verifier, stagingPublicUrl: 'https://stg.test', prodPublicUrl: 'https://prod.test',
    adminRepository: 'VaultLearningGames/vault-publisher', adminEnvironment: 'production', previewRetentionDays: 90, taskInvokerEmail: 'x@y' });
  const pages = async () => [await (await app.request('/login')).text(), await (await as('vera', 'none', 'viewer').get('/s/fieldday')).text(),
    await (await as('boss', 'admin').get('/vault/listings')).text()];

  test('the staging portal warns, on every page, that staging holds no content (production does) and anything saved is thrown away, and links to production', async () => {
    app = createApp({ ...base(), portal: { baseUrl: 'https://portal.vaultlearninggames-staging.org', sessionSecret: SECRET, vaultAdmins: ['boss'] } });
    for (const page of await pages()) {
      assert.match(page, /<body class="staging"><div class="env-banner" role="note" aria-label="This is the staging portal">/);
      assert.match(page, /Staging portal: for previewing features, not for content\./);
      assert.match(page, /class="env-sync" data-sync-at="\d{4}-\d\d-\d\dT\d\d:00:00\.000Z"/, 'sync countdown');
      assert.match(page, /Next sync from production/);
      assert.match(page, /Content is written on the production portal and flows down to staging/);
      assert.match(page, /<a href="https:\/\/portal\.vaultlearninggames\.org\/">portal\.vaultlearninggames\.org<\/a>/);
      assert.doesNotMatch(page.match(/<div class="env-banner"[^]*?<\/div>/)![0], /data-close|dismiss/i, 'it can’t be dismissed');
    }
  });

  test('production, and any address without "staging" in it, shows no banner', async () => {
    for (const baseUrl of ['https://portal.vaultlearninggames.org', 'https://portal.test']) {
      app = createApp({ ...base(), portal: { baseUrl, sessionSecret: SECRET, vaultAdmins: ['boss'] } });
      for (const page of await pages()) {
        assert.doesNotMatch(page, /env-banner|Staging portal|class="staging"|env-sync/, baseUrl);
      }
    }
  });

  test('the production address comes from the staging one', () => {
    assert.equal(stagingProductionUrl('https://portal.vaultlearninggames-staging.org'), 'https://portal.vaultlearninggames.org');
    assert.equal(stagingProductionUrl('https://staging.example.org/'), 'https://example.org');
    assert.equal(stagingProductionUrl('https://my-staging-box.example.org'), '', 'staging, but no production address to name');
    assert.equal(stagingProductionUrl('https://portal.vaultlearninggames.org'), null);
    assert.equal(stagingProductionUrl('not a url'), null);
  });
});

describe('seeing studios and games', () => {
  test('members see their studio’s staging versions; non-members get nothing', async () => {
    const viewer = as('vera', 'none', 'viewer');
    const page = await (await viewer.get('/s/fieldday/g/aqualab')).text();
    assert.match(page, /v1\.0/);
    assert.match(page, /https:\/\/stg\.test\/fieldday\/aqualab\/v1\.0\//);
    assert.doesNotMatch(page, /Release…|Request release…/); // viewers can't act
    const stranger = as('sam');
    assert.equal((await stranger.get('/s/fieldday/g/aqualab')).status, 404);
    assert.equal((await stranger.get('/s/ucalgary')).status, 404);
  });

  test('maintainers see Request release; release managers see Release', async () => {
    assert.match(await (await as('mia', 'none', 'maintainer').get('/s/fieldday/g/aqualab')).text(), /Request release…/);
    assert.match(await (await as('rita', 'release_manager').get('/s/fieldday/g/aqualab')).text(), /Release…/);
  });

  test('every page renders for Vault staff', async () => {
    const boss = as('boss', 'admin');
    assert.equal((await boss.get('/')).headers.get('location'), '/vault/analytics');
    for (const p of ['/s/fieldday', '/s/fieldday/g/aqualab', '/s/fieldday/register', '/s/fieldday/members', '/vault', '/vault/people', '/vault/activity']) {
      const r = await boss.get(p);
      assert.equal(r.status, 200, p);
    }
    assert.equal((await as('vera', 'none', 'viewer').get('/vault')).status, 403);
  });
});

describe('releasing from the web', () => {
  test('a maintainer requests, a release manager approves and it goes live', async () => {
    const mia = as('mia', 'none', 'maintainer');
    let r = await mia.post(`${G}/request`, { ref: 'v1.0', version: 'v1.0', notes: 'first release' });
    assert.equal(r.status, 200);
    const id = ((await r.json()) as any).id;
    assert.equal((await mia.post(`/portal/api/requests/${id}/approve`, { makeCurrent: true })).status, 403); // can't approve own studio's
    const rita = as('rita', 'release_manager');
    r = await rita.post(`/portal/api/requests/${id}/approve`, { makeCurrent: true });
    assert.equal(r.status, 200);
    assert.equal(db.releaseRequest(id)?.status, 'approved');
    assert.ok(prod.objects.has('fieldday/aqualab/_releases/v1.0/index.html'));
    assert.match(new TextDecoder().decode(prod.data.get('fieldday/aqualab/current.json')), /"version":"v1\.0"/);
    assert.ok(prod.objects.has('fieldday/aqualab/index.html')); // served in place
    assert.equal(db.releases(db.game(1, 'aqualab')!.id)[0].approved_by, 'user:rita');
  });

  test('release managers release directly, promote and roll back', async () => {
    const rita = as('rita', 'release_manager');
    assert.equal((await rita.post(`${G}/release`, { ref: 'v1.0', version: 'v1.0', makeCurrent: true })).status, 200);
    assert.equal((await rita.post(`${G}/release`, { ref: 'v1.1', version: 'v1.1', makeCurrent: true })).status, 200);
    assert.equal((await rita.post(`${G}/release`, { ref: 'v1.1', version: 'v1.1' })).status, 409); // never twice
    const back = await rita.post(`${G}/promote`, { version: 'v1.0' });
    // An open request for a version that gets released another way is closed as approved.
    const mia = as('mia', 'none', 'maintainer');
    const req = ((await (await mia.post(`${G}/request`, { ref: 'v1.1', version: 'v2' })).json()) as any).id;
    await rita.post(`${G}/release`, { ref: 'v1.1', version: 'v2' });
    assert.equal(db.releaseRequest(req)?.status, 'approved');
    assert.equal(((await back.json()) as any).rollback, true);
  });

  test('studio members can’t release, and requests need the portal header', async () => {
    const mia = as('mia', 'none', 'admin');
    assert.equal((await mia.post(`${G}/release`, { ref: 'v1.0', version: 'v1.0' })).status, 403);
    assert.equal((await as('vera', 'none', 'viewer').post(`${G}/promote`, { version: 'v1.0' })).status, 403);
    assert.equal((await as('vera', 'none', 'viewer').post(`${G}/request`, { ref: 'v1.0', version: 'v1.0' })).status, 403);
    assert.equal((await as('rita', 'release_manager').post(`${G}/release`, { ref: 'v1.0', version: 'v1.0' }, {})).status, 403);
  });

  test('bad requests explain themselves', async () => {
    const mia = as('mia', 'none', 'maintainer');
    const bad = await mia.post(`${G}/request`, { ref: 'nope', version: 'v9' });
    assert.equal(bad.status, 404);
    assert.match(((await bad.json()) as any).error, /isn’t on staging/);
    assert.equal((await mia.post(`${G}/request`, { ref: 'v1.0', version: '../x' })).status, 400);
  });

  test('send back and withdraw', async () => {
    const mia = as('mia', 'none', 'maintainer');
    const id1 = ((await (await mia.post(`${G}/request`, { ref: 'v1.0', version: 'v1.0' })).json()) as any).id;
    const id2 = ((await (await mia.post(`${G}/request`, { ref: 'v1.1', version: 'v1.1' })).json()) as any).id;
    const rita = as('rita', 'release_manager');
    assert.equal((await rita.post(`/portal/api/requests/${id1}/reject`, {})).status, 400);
    assert.equal((await rita.post(`/portal/api/requests/${id1}/reject`, { note: 'crashes on iPad' })).status, 200);
    assert.equal(db.releaseRequest(id1)?.status, 'rejected');
    assert.equal((await mia.post(`/portal/api/requests/${id2}/withdraw`)).status, 200);
    assert.equal((await rita.post(`/portal/api/requests/${id2}/approve`, {})).status, 409);
  });
});

describe('file browser', () => {
  test('members browse their studio’s staging and production folders', async () => {
    staging.objects.set('fieldday/aqualab/v1.0/Build/game.wasm.br', 2_000_000);
    staging.objects.set('ucalgary/tq/develop/index.html', 5);
    const mia = as('mia', 'none', 'viewer');
    const root = await (await mia.get('/s/fieldday/files')).text();
    assert.match(root, /aqualab\//);
    assert.doesNotMatch(root, /ucalgary|tq\//);
    const build = await (await mia.get('/s/fieldday/files?path=aqualab/v1.0/')).text();
    assert.match(build, /Build\//);
    assert.match(build, /index\.html/);
    assert.match(build, /https:\/\/stg\.test\/fieldday\/aqualab\/v1\.0\/index\.html/);
    const wasm = await (await mia.get('/s/fieldday/files?path=aqualab/v1.0/Build/')).text();
    assert.match(wasm, /application\/wasm · br/);
    assert.match(wasm, /1\.9 MB/);
    const prodPage = await (await mia.get('/s/fieldday/files?env=production')).text();
    assert.match(prodPage, /Nothing released to production yet/);
  });

  test('other studios and odd paths are refused', async () => {
    const mia = as('mia', 'none', 'viewer');
    assert.equal((await mia.get('/s/ucalgary/files')).status, 404);
    assert.equal((await mia.get('/s/fieldday/files?path=../ucalgary/')).status, 404);
    assert.equal((await mia.get('/s/fieldday/files?path=aqualab//')).status, 404);
    const out = await app.request('/s/fieldday/files?path=aqualab/');
    assert.equal(out.headers.get('location'), '/login?next=%2Fs%2Ffieldday%2Ffiles%3Fpath%3Daqualab%2F');
  });
});

describe('studios switching approved releases', () => {
  async function twoReleases() {
    const rita = as('rita', 'release_manager');
    await rita.post(`${G}/release`, { ref: 'v1.0', version: 'v1.0', makeCurrent: true });
    await rita.post(`${G}/release`, { ref: 'v1.1', version: 'v1.1', makeCurrent: true });
    return rita;
  }
  const current = () => db.currentRelease(db.game(db.studioBySlug('fieldday')!.id, 'aqualab')!.id)?.version;

  test('maintainers roll back and forward; viewers can’t', async () => {
    await twoReleases();
    const mia = as('mia', 'none', 'maintainer');
    const back = await mia.post(`${G}/promote`, { version: 'v1.0' });
    assert.equal(back.status, 200);
    assert.equal(((await back.json()) as any).rollback, true);
    assert.equal(current(), 'v1.0');
    assert.equal((await as('vera', 'none', 'viewer').post(`${G}/promote`, { version: 'v1.1' })).status, 403);
    assert.equal((await mia.post(`${G}/promote`, { version: 'v9' })).status, 404); // only approved versions
    assert.match(await (await as('boss', 'admin').get('/vault')).text(), /Rolled back[\s\S]*v1\.1 → v1\.0[\s\S]*mia/);
    assert.match(await (await mia.get('/s/fieldday/g/aqualab')).text(), /Make current/);
    assert.doesNotMatch(await (await mia.get('/s/fieldday/g/aqualab')).text(), /Withdraw…|>Freeze</);
  });

  test('Vault withdraws a release so nobody can make it current', async () => {
    const rita = await twoReleases();
    assert.equal((await rita.post(`${G}/withdraw`, { ref: 'v1.1', note: 'x' })).status, 409); // current
    assert.equal((await rita.post(`${G}/withdraw`, { ref: 'v1.0' })).status, 400);            // needs a reason
    const mia = as('mia', 'none', 'admin');
    assert.equal((await mia.post(`${G}/withdraw`, { ref: 'v1.0', note: 'x' })).status, 403);
    assert.equal((await rita.post(`${G}/withdraw`, { ref: 'v1.0', note: 'logs names' })).status, 200);
    const refused = await mia.post(`${G}/promote`, { version: 'v1.0' });
    assert.equal(refused.status, 409);
    assert.match(((await refused.json()) as any).error, /withdrawn by Vault: logs names/);
    assert.equal((await rita.post(`${G}/promote`, { version: 'v1.0' })).status, 409); // Vault too, until restored
    assert.match(await (await mia.get('/s/fieldday/g/aqualab')).text(), /Withdrawn[\s\S]*logs names/);
    assert.equal((await rita.post(`${G}/withdraw`, { ref: 'v1.0', restore: '1' })).status, 200);
    assert.equal((await mia.post(`${G}/promote`, { version: 'v1.0' })).status, 200);
  });

  test('a frozen game can only be switched by Vault', async () => {
    const rita = await twoReleases();
    assert.equal((await rita.post(`${G}/freeze`, { frozen: '1' })).status, 400);
    assert.equal((await rita.post(`${G}/freeze`, { frozen: '1', note: 'study until Dec 15' })).status, 200);
    const mia = as('mia', 'none', 'maintainer');
    const refused = await mia.post(`${G}/promote`, { version: 'v1.0' });
    assert.equal(refused.status, 403);
    assert.match(((await refused.json()) as any).error, /frozen aqualab \(study until Dec 15\)/);
    assert.match(await (await mia.get('/s/fieldday/g/aqualab')).text(), /Frozen[\s\S]*study until Dec 15/);
    assert.equal((await mia.post(`${G}/freeze`, { frozen: '' })).status, 403);
    assert.equal((await rita.post(`${G}/promote`, { version: 'v1.0' })).status, 200);
    assert.equal((await rita.post(`${G}/freeze`, { frozen: '' })).status, 200);
    assert.equal((await mia.post(`${G}/promote`, { version: 'v1.1' })).status, 200);
  });
});

describe('deleting a game', () => {
  test('studio members who can edit, and Vault content editors, delete it after typing its name; files and records go, listings stay', async () => {
    const boss = as('boss', 'admin');
    await boss.post(`${G}/release`, { ref: 'v1.0', version: 'v1.0', makeCurrent: true });
    prod.objects.set('fieldday/aqualab-two/index.html', 1);   // a neighbour whose name starts the same survives
    const mia = as('mia', 'none', 'maintainer');   // studio.view, studio.edit, studio.request_publish
    const page = await (await mia.get('/s/fieldday/g/aqualab?tab=cdn')).text();
    assert.match(page, /Danger zone[\s\S]*Type <b class="mono">aqualab<\/b> to confirm/);
    const vera = as('vera', 'none', 'viewer'), bea = as('bea', 'none');
    db.setVaultPermissions('bea', ['vault.blog.edit', 'vault.users.maintain'], 'test');
    db.setMembership(db.studioBySlug('fieldday')!.id, 'rex', ['studio.request_publish'], 'test');
    const rex = as('rex', 'none');
    for (const who of [vera, bea, rex]) {
      assert.doesNotMatch(await (await who.get('/s/fieldday/g/aqualab?tab=cdn')).text(), /Danger zone/);
      assert.equal((await who.post(`${G}/delete`, { confirm: 'aqualab' })).status, 403);
    }
    assert.equal((await mia.post(`${G}/delete`, { confirm: 'aqua' })).status, 400, 'must type the name');
    assert.ok(db.game(db.studioBySlug('fieldday')!.id, 'aqualab'));
    assert.equal((await mia.post(`${G}/delete`, { confirm: 'aqualab' })).status, 200);
    assert.equal(db.game(db.studioBySlug('fieldday')!.id, 'aqualab'), undefined);
    assert.equal([...staging.objects.keys()].filter((k) => k.startsWith('fieldday/aqualab/')).length, 0);
    assert.deepEqual([...prod.objects.keys()], ['fieldday/aqualab-two/index.html']);
    assert.equal((await mia.get('/s/fieldday/g/aqualab')).status, 404);
    assert.ok(db.recentAudit(5).some((a) => a.action === 'game.delete' && a.target === 'fieldday/aqualab/'));
  });

  test('Vault release managers can delete too', async () => {
    assert.equal((await as('rita', 'release_manager').post(`${G}/delete`, { confirm: 'aqualab' })).status, 200);
    assert.equal(db.game(db.studioBySlug('fieldday')!.id, 'aqualab'), undefined);
  });
});

describe('user management', () => {
  test('studio members who maintain users manage members; others can’t', async () => {
    const ada = as('ada', 'none', 'admin');
    const fd = db.studioBySlug('fieldday')!.id;
    assert.equal((await ada.post('/portal/api/s/fieldday/members', { login: 'newbie', permissions: ['studio.edit'] })).status, 200);
    assert.deepEqual(db.studioPermissionsOf(fd, 'NEWBIE'), ['studio.view', 'studio.edit']); // case-insensitive; Edit implies View
    assert.equal((await ada.post('/portal/api/s/fieldday/members', { login: 'newbie', 'studio.view': true, 'studio.request_publish': 'on' })).status, 200, 'the editor’s checkboxes');
    assert.deepEqual(db.studioPermissionsOf(fd, 'newbie'), ['studio.view', 'studio.request_publish']);
    assert.equal((await ada.post('/portal/api/s/fieldday/members', { login: 'bad user!', permissions: ['studio.view'] })).status, 400);
    assert.equal((await ada.post('/portal/api/s/fieldday/members', { login: 'x', permissions: ['studio.publish'] })).status, 400, 'not a permission');
    assert.equal((await ada.post('/portal/api/s/fieldday/members', { login: 'x', 'studio.publish': true })).status, 400, 'a mistyped checkbox');
    assert.equal((await ada.post('/portal/api/s/fieldday/members', { login: 'x', permissions: [] })).status, 400, 'at least View');
    assert.equal((await ada.post('/portal/api/s/fieldday/members', { login: 'x', role: 'viewer' })).status, 400, 'roles are gone');
    assert.equal((await ada.post('/portal/api/s/fieldday/members', { login: 'ada', permissions: ['studio.view'] })).status, 409); // the only one who maintains users
    assert.equal((await as('mia', 'none', 'maintainer').post('/portal/api/s/fieldday/members', { login: 'x', permissions: STUDIO_PERMISSIONS })).status, 403);
    assert.equal((await ada.post('/portal/api/s/fieldday/members/remove', { login: 'newbie' })).status, 200);
    assert.equal(db.membership(fd, 'newbie'), undefined);
  });

  test('Vault staff who maintain users set Vault permissions, but not their own', async () => {
    const boss = as('boss', 'admin');
    db.upsertUser({ github_id: 'id-rita', login: 'rita', name: null, avatar_url: null });
    const set = (who: ReturnType<typeof as>, body: unknown) => who.post('/portal/api/vault/permissions', body);
    assert.equal((await set(boss, { login: 'rita', permissions: ['vault.content.edit'] })).status, 200);
    assert.deepEqual(db.vaultPermissionsOf('rita'), ['vault.content.edit']);
    assert.equal(db.userByLogin('rita')?.vault_role, 'release_manager', 'the old column follows');
    assert.equal((await set(boss, { login: 'rita', 'vault.content.edit': true, 'vault.blog.edit': 'on' })).status, 200, 'the editor’s checkboxes');
    assert.deepEqual(db.vaultPermissionsOf('rita'), ['vault.content.edit', 'vault.blog.edit']);
    assert.equal((await set(boss, { login: 'rita', permissions: ['vault.admin'] })).status, 400);
    assert.equal((await set(boss, { login: 'boss', permissions: [] })).status, 400);
    assert.equal((await set(as('rita', ['vault.content.edit', 'vault.blog.edit']), { login: 'boss', permissions: [] })).status, 403);
    assert.deepEqual(db.vaultPermissionsOf('boss'), VAULT_PERMISSIONS);
  });
});

describe('studio website', () => {
  const W = '/portal/api/s/fieldday/website';
  const website = () => db.studioBySlug('fieldday')!.website;

  test('only absolute http(s) addresses are accepted, trimmed; empty clears', () => {
    assert.equal(studioWebsite('  https://fielddaylab.wisc.edu/  '), 'https://fielddaylab.wisc.edu/');
    assert.equal(studioWebsite('http://example.org/studio?a=1'), 'http://example.org/studio?a=1');
    assert.equal(studioWebsite(''), null);
    assert.equal(studioWebsite('   '), null);
    assert.equal(studioWebsite(undefined), null);
    for (const bad of ['javascript:alert(1)', 'data:text/html,hi', 'ftp://example.org/', 'example.org', '/about', 'https://', 'https://exa mple.org/', 'https://user:pw@example.org/', `https://example.org/${'a'.repeat(300)}`]) {
      assert.throws(() => studioWebsite(bad), bad);
    }
  });

  test('a new database has no website until one is set', () => {
    assert.equal(website(), null);
    const cols = db.sqlite.prepare('PRAGMA table_info(studios)').all() as { name: string; notnull: number }[];
    assert.equal(cols.find((c) => c.name === 'website')?.notnull, 0);
  });

  test('studio admins and Vault admins set it; maintainers, viewers and release managers can’t', async () => {
    assert.equal((await as('mia', 'none', 'maintainer').post(W, { website: 'https://x.test/' })).status, 403);
    assert.equal((await as('vera', 'none', 'viewer').post(W, { website: 'https://x.test/' })).status, 403);
    assert.equal((await as('rm', 'release_manager').post(W, { website: 'https://x.test/' })).status, 403);
    assert.equal((await as('sam').post(W, { website: 'https://x.test/' })).status, 403);
    assert.equal(website(), null);
    const ada = as('ada', 'none', 'admin');
    assert.equal((await ada.post(W, { website: 'javascript:alert(1)' })).status, 400);
    assert.equal((await ada.post(W, { website: ' https://fielddaylab.wisc.edu/ ' })).status, 200);
    assert.equal(website(), 'https://fielddaylab.wisc.edu/');
    assert.equal((await as('boss', 'admin').post(W, { website: 'https://fielddaylab.org/' })).status, 200);
    assert.equal(website(), 'https://fielddaylab.org/');
    const log = db.auditFor(['studio.website'], 5);
    assert.equal(log.length, 2);
    assert.deepEqual(JSON.parse(log[0].detail_json!), { from: 'https://fielddaylab.wisc.edu/', to: 'https://fielddaylab.org/' });
    assert.equal((await ada.post(W, { website: '' })).status, 200);
    assert.equal(website(), '', 'cleared');
  });

  test('the Members page shows it; only those who can change it get the form', async () => {
    db.setStudioWebsite(db.studioBySlug('fieldday')!.id, 'https://fielddaylab.wisc.edu/');
    const viewerPage = await (await as('vera', 'none', 'viewer').get('/s/fieldday/members')).text();
    assert.match(viewerPage, /href="https:\/\/fielddaylab\.wisc\.edu\/"/);
    assert.doesNotMatch(viewerPage, /data-api="\/portal\/api\/s\/fieldday\/website"/);
    assert.match(await (await as('ada', 'none', 'admin').get('/s/fieldday/members')).text(), /data-api="\/portal\/api\/s\/fieldday\/website"/);
    assert.match(await (await as('boss', 'admin').get('/s/fieldday/members')).text(), /data-api="\/portal\/api\/s\/fieldday\/website"/);
  });

  test('the studio-websites seed fills in websites never set, and never overrides the portal', async () => {
    const r = db.seedStudioWebsites({ fieldday: 'https://fielddaylab.wisc.edu/', ucalgary: 'javascript:x', nosuch: 'https://x.test/' });
    assert.deepEqual(r, { set: ['fieldday'], invalid: ['ucalgary'] });
    assert.equal(website(), 'https://fielddaylab.wisc.edu/');
    await as('ada', 'none', 'admin').post(W, { website: 'https://portal-edit.test/' });
    db.seedStudioWebsites({ fieldday: 'https://fielddaylab.wisc.edu/' });
    assert.equal(website(), 'https://portal-edit.test/', 'a portal edit wins');
    await as('ada', 'none', 'admin').post(W, { website: '' });
    db.seedStudioWebsites({ fieldday: 'https://fielddaylab.wisc.edu/' });
    assert.equal(website(), '', 'clearing it in the portal also wins');
    assert.equal(db.studioBySlug('ucalgary')!.website, null);
  });
});

describe('portal address', () => {
  test('browsers on the default run.app address go to the portal address; the API still answers there', async () => {
    const page = await app.request('https://vault-publisher-abc-uc.a.run.app/s/fieldday?x=1', { headers: { host: 'vault-publisher-abc-uc.a.run.app' } });
    assert.equal(page.status, 301);
    assert.equal(page.headers.get('location'), 'https://portal.test/s/fieldday?x=1');
    const api = await app.request('https://vault-publisher-abc-uc.a.run.app/v1/releases/fieldday/aqualab', { headers: { host: 'vault-publisher-abc-uc.a.run.app' } });
    assert.equal(api.status, 200);
    assert.equal((await app.request('/health', { headers: { host: 'vault-publisher-abc-uc.a.run.app' } })).status, 200);
  });
});

describe('import production content (staging only)', () => {
  // The test portal URL (https://portal.test) is not a staging URL, so the endpoint is not registered.
  test('endpoint is not registered on a non-staging portal', async () => {
    const r = await app.request('/portal/api/import-production', { method: 'POST', headers: { 'X-Requested-With': 'vault-portal' } });
    assert.equal(r.status, 404);
  });

  // A staging portal (URL contains "staging") registers the endpoint.
  test('staging portal: signed-out request is refused', async () => {
    const stagingApp = createApp({
      db, staging, production: prod, verifier,
      stagingPublicUrl: 'https://stg.test', prodPublicUrl: 'https://prod.test',
      adminRepository: 'VaultLearningGames/vault-publisher', adminEnvironment: 'production',
      previewRetentionDays: 90, taskInvokerEmail: 'x@y',
      portal: {
        baseUrl: 'https://portal-staging.test', sessionSecret: SECRET, vaultAdmins: ['boss'],
        oauth: { authorizeUrl: () => 'https://github.test/', exchange: async (code: string) => ({ github_id: `id-${code}`, login: code, name: null, avatar_url: null }) },
      },
    });
    const r = await stagingApp.request('/portal/api/import-production', { method: 'POST', headers: { 'X-Requested-With': 'vault-portal' } });
    assert.equal(r.status, 401);
  });

  test('staging portal: signed-in user imports production content', async () => {
    const stagingDb = new Db(':memory:');
    stagingDb.syncStudios([{ slug: 'fieldday', name: 'Field Day Lab', github_owner: 'fielddaylab', github_owner_id: '1881825' }]);
    const catalog = {
      version: 1, generated_at: '2026-01-01T00:00:00Z',
      featured: [{ slug: 'wake', blurb: 'test', image: '', sequence: 1 }],
      studios: [{ slug: 'fieldday', name: 'Field Day Lab', url: null }],
      games: [{
        slug: 'wake', title: 'Wake', studio: { slug: 'fieldday', name: 'Field Day Lab', url: null },
        makers: ['Field Day Lab'], short_description: '', about: '', grades: [], subjects: [], topics: [],
        standards: [], related_curriculum: '', gameplay_video: '', hero_image: '', thumb_image: '',
        screenshots: [], card_title: 'Wake', card_excerpt: '', card_categories: [], card_tags: [],
        seo_title: 'Wake', seo_description: '', created_at: '2026-01-01T00:00:00Z',
        page_address: 'wake', aliases: [], page_layout: 'standard', theme: 'light',
        hero_background: null, logo_image: null,
        play: { url: '', source: 'url' as const, release: null, embed: true, fit: null, min_width: null, min_height: null },
        published_at: '2026-01-01T00:00:00Z',
      }],
      images: [],
    };
    const fetchFn = (async () => new Response(JSON.stringify(catalog), { status: 200, headers: { 'Content-Type': 'application/json' } })) as typeof fetch;
    const stagingApp = createApp({
      db: stagingDb, staging: new FakeStorage(), production: new FakeStorage(), verifier,
      stagingPublicUrl: 'https://stg.test', prodPublicUrl: 'https://prod.test',
      adminRepository: 'VaultLearningGames/vault-publisher', adminEnvironment: 'production',
      previewRetentionDays: 90, taskInvokerEmail: 'x@y',
      portal: {
        baseUrl: 'https://portal-staging.test', sessionSecret: SECRET, vaultAdmins: ['boss'],
        oauth: { authorizeUrl: () => 'https://github.test/', exchange: async (code: string) => ({ github_id: `id-${code}`, login: code, name: null, avatar_url: null }) },
      },
      fetch: fetchFn,
    });
    // Sign in and grant Vault permissions (the vaultAdmins bootstrap only fires on OAuth callback)
    const u = stagingDb.upsertUser({ github_id: 'id-boss', login: 'boss', name: null, avatar_url: null });
    stagingDb.setVaultPermissions('boss', VAULT_PERMISSIONS, 'test');
    const cookie = `vault_session=${signSession(u.id, SECRET)}`;
    const r = await stagingApp.request('/portal/api/import-production', { method: 'POST', headers: { Cookie: cookie, 'X-Requested-With': 'vault-portal', 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(r.status, 200);
    const body = (await r.json()) as any;
    assert.equal(body.ok, true);
    assert.equal(body.listingsCreated, 1);
    assert.ok(stagingDb.listing('wake'));
    assert.ok(stagingDb.listing('wake')!.published);
  });

  test('staging portal: non-privileged user gets 403', async () => {
    const stagingDb = new Db(':memory:');
    stagingDb.syncStudios([{ slug: 'fieldday', name: 'Field Day Lab', github_owner: 'fielddaylab', github_owner_id: '1881825' }]);
    const stagingApp = createApp({
      db: stagingDb, staging: new FakeStorage(), production: new FakeStorage(), verifier,
      stagingPublicUrl: 'https://stg.test', prodPublicUrl: 'https://prod.test',
      adminRepository: 'VaultLearningGames/vault-publisher', adminEnvironment: 'production',
      previewRetentionDays: 90, taskInvokerEmail: 'x@y',
      portal: {
        baseUrl: 'https://portal-staging.test', sessionSecret: SECRET, vaultAdmins: ['boss'],
        oauth: { authorizeUrl: () => 'https://github.test/', exchange: async (code: string) => ({ github_id: `id-${code}`, login: code, name: null, avatar_url: null }) },
      },
    });
    // A signed-in studio member with no Vault permissions
    const u = stagingDb.upsertUser({ github_id: 'id-vera', login: 'vera', name: null, avatar_url: null });
    stagingDb.setVaultRole(u.id, 'none');
    stagingDb.setMembership(stagingDb.studioBySlug('fieldday')!.id, 'vera', 'viewer', 'test');
    const cookie = `vault_session=${signSession(u.id, SECRET)}`;
    const r = await stagingApp.request('/portal/api/import-production', { method: 'POST', headers: { Cookie: cookie, 'X-Requested-With': 'vault-portal', 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(r.status, 403);
    const body = (await r.json()) as any;
    assert.match(body.error, /Vault staff who can edit game\/studio content/);
  });

  test('staging portal: fetch failure returns an error', async () => {
    const stagingDb = new Db(':memory:');
    stagingDb.syncStudios([{ slug: 'fieldday', name: 'Field Day Lab', github_owner: 'fielddaylab', github_owner_id: '1881825' }]);
    const fetchFn = (async () => new Response('Not Found', { status: 404 })) as typeof fetch;
    const stagingApp = createApp({
      db: stagingDb, staging: new FakeStorage(), production: new FakeStorage(), verifier,
      stagingPublicUrl: 'https://stg.test', prodPublicUrl: 'https://prod.test',
      adminRepository: 'VaultLearningGames/vault-publisher', adminEnvironment: 'production',
      previewRetentionDays: 90, taskInvokerEmail: 'x@y',
      portal: {
        baseUrl: 'https://portal-staging.test', sessionSecret: SECRET, vaultAdmins: ['boss'],
        oauth: { authorizeUrl: () => 'https://github.test/', exchange: async (code: string) => ({ github_id: `id-${code}`, login: code, name: null, avatar_url: null }) },
      },
      fetch: fetchFn,
    });
    const u = stagingDb.upsertUser({ github_id: 'id-boss', login: 'boss', name: null, avatar_url: null });
    stagingDb.setVaultPermissions('boss', VAULT_PERMISSIONS, 'test');
    const cookie = `vault_session=${signSession(u.id, SECRET)}`;
    const r = await stagingApp.request('/portal/api/import-production', { method: 'POST', headers: { Cookie: cookie, 'X-Requested-With': 'vault-portal', 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(r.status, 500);
  });
});
