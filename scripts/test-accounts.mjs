import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  applyAccountSnapshot,
  clearCurrentAccountAuth,
  hasUsableSnapshot,
  prepareNewAccountWithRestart,
  readAccountsStore,
  selectFallbackAccount,
  snapshotCurrentAccount,
  switchAccountWithRestart,
  writeAccountsStore,
} from '../src/accounts.mjs';
import { evaluatePostSwitchEmailCheck } from '../src/daemon.mjs';

function makeSecret(email, { unified = false, tokenSuffix = 'tok' } = {}) {
  const payload = {
    token: {
      access_token: `access-${tokenSuffix}`,
      refresh_token: `refresh-${tokenSuffix}`,
    },
    auth_method: 'consumer',
    ...(unified ? { unified: true } : {}),
    id_token_email: email,
    writer_id: `writer-${tokenSuffix}`,
  };
  return JSON.stringify(payload);
}

function createHarness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-accounts-test-'));
  const accountsFile = path.join(dir, 'accounts.json');
  const appSupportDir = path.join(dir, 'AppSupport');
  const unifiedFlagPath = path.join(dir, '.gemini', 'antigravity-unified-session');
  fs.mkdirSync(appSupportDir, { recursive: true });

  const keyring = new Map();
  let failWriteOnAccount = '';
  const readSecretFn = ({ account = 'antigravity' } = {}) => keyring.get(account) || '';
  const writeSecretFn = (secret, { account = 'antigravity' } = {}) => {
    if (failWriteOnAccount && account === failWriteOnAccount) {
      throw new Error(`mock write failure on ${account}`);
    }
    keyring.set(account, secret);
  };
  const deleteSecretFn = ({ account = 'antigravity' } = {}) => {
    if (failWriteOnAccount && account === failWriteOnAccount) {
      throw new Error(`mock delete failure on ${account}`);
    }
    return keyring.delete(account);
  };

  const setAppStorageUser = (email) => {
    fs.writeFileSync(
      path.join(appSupportDir, 'app_storage.json'),
      JSON.stringify({
        'agy.onboarding.lastLoginUsername': JSON.stringify(email),
        'agy.onboarding.lastLoginIsGcpTos': 'false',
        'jetski.onboarding.lastLoginUsername': JSON.stringify(email),
      }),
      'utf8'
    );
  };

  return {
    dir,
    accountsFile,
    appSupportDir,
    unifiedFlagPath,
    keyring,
    readSecretFn,
    writeSecretFn,
    deleteSecretFn,
    setAppStorageUser,
    setFailOn(account) {
      failWriteOnAccount = account;
    },
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

export async function runAccountsRegressionTests() {
  // 1. 只有旧版凭据：保存并切回时仅写 antigravity，删除 antigravity-unified 与标记文件
  {
    const h = createHarness();
    try {
      const legacyA = makeSecret('legacy@example.com', { unified: false, tokenSuffix: 'leg-a' });
      h.keyring.set('antigravity', legacyA);
      h.setAppStorageUser('legacy@example.com');
      fs.writeFileSync(path.join(h.appSupportDir, 'credential-user-scope'), 'scope-legacy', 'utf8');

      const saved = snapshotCurrentAccount({
        accountsFile: h.accountsFile,
        appSupportDir: h.appSupportDir,
        profile: { email: 'legacy@example.com', name: 'Legacy User', planName: 'Pro' },
        readSecretFn: h.readSecretFn,
        unifiedFlagPath: h.unifiedFlagPath,
      });
      assert.equal(saved.keychainSecret, legacyA);
      assert.equal(saved.unifiedKeychainSecret, undefined);
      assert.equal(hasUsableSnapshot(saved), true);

      // 模拟当前处于另一账号的 unified 状态，切回旧快照应清空 unified 槽位与标记文件
      h.keyring.set('antigravity-unified', makeSecret('other@example.com', { unified: true, tokenSuffix: 'u-other' }));
      fs.mkdirSync(path.dirname(h.unifiedFlagPath), { recursive: true });
      fs.writeFileSync(h.unifiedFlagPath, '', 'utf8');

      applyAccountSnapshot({
        accountId: 'legacy@example.com',
        accountsFile: h.accountsFile,
        appSupportDir: h.appSupportDir,
        readSecretFn: h.readSecretFn,
        writeSecretFn: h.writeSecretFn,
        deleteSecretFn: h.deleteSecretFn,
        unifiedFlagPath: h.unifiedFlagPath,
      });
      assert.equal(h.keyring.get('antigravity'), legacyA);
      assert.equal(h.keyring.has('antigravity-unified'), false);
      assert.equal(fs.existsSync(h.unifiedFlagPath), false);
    } finally {
      h.cleanup();
    }
  }

  // 2. 只有新版凭据：保存并切换（含 switchAccountWithRestart 与 selectFallbackAccount）
  {
    const h = createHarness();
    try {
      const unifiedB = makeSecret('unified@example.com', { unified: true, tokenSuffix: 'uni-b' });
      h.keyring.set('antigravity-unified', unifiedB);
      fs.mkdirSync(path.dirname(h.unifiedFlagPath), { recursive: true });
      fs.writeFileSync(h.unifiedFlagPath, '', 'utf8');
      h.setAppStorageUser('unified@example.com');

      const saved = snapshotCurrentAccount({
        accountsFile: h.accountsFile,
        appSupportDir: h.appSupportDir,
        profile: { email: 'unified@example.com', planName: 'Ultra' },
        readSecretFn: h.readSecretFn,
        unifiedFlagPath: h.unifiedFlagPath,
      });
      assert.equal(saved.unifiedKeychainSecret, unifiedB);
      assert.equal(saved.keychainSecret, undefined);

      // 确认仅含新版凭据的账号可以被选为备用账号并执行完整切号流程
      const fallback = selectFallbackAccount({ accountsFile: h.accountsFile, excludeIds: [] });
      assert.equal(fallback?.email, 'unified@example.com');

      // 模拟系统中残留另一账号旧版凭据且无标记文件
      h.keyring.set('antigravity', makeSecret('stale@example.com', { unified: false, tokenSuffix: 'stale' }));
      h.keyring.delete('antigravity-unified');
      fs.unlinkSync(h.unifiedFlagPath);

      const switched = await switchAccountWithRestart({
        accountId: 'unified@example.com',
        accountsFile: h.accountsFile,
        appSupportDir: h.appSupportDir,
        platform: 'win32',
        readSecretFn: h.readSecretFn,
        writeSecretFn: h.writeSecretFn,
        deleteSecretFn: h.deleteSecretFn,
        unifiedFlagPath: h.unifiedFlagPath,
        quitFn: async () => true,
        launchFn: () => ({ launched: true }),
        waitLaunchFn: async () => true,
      });
      assert.equal(switched.email, 'unified@example.com');
      assert.equal(h.keyring.get('antigravity-unified'), unifiedB);
      assert.equal(h.keyring.has('antigravity'), false);
      assert.equal(fs.existsSync(h.unifiedFlagPath), true);
    } finally {
      h.cleanup();
    }
  }

  // 3. 两套凭据属于同一账号：两份原始凭据完整保留，缺失其中一份时不覆盖另一份
  {
    const h = createHarness();
    try {
      const legSame = makeSecret('same@example.com', { unified: false, tokenSuffix: 'same-leg' });
      const uniSame = makeSecret('same@example.com', { unified: true, tokenSuffix: 'same-uni' });
      h.keyring.set('antigravity', legSame);
      h.keyring.set('antigravity-unified', uniSame);
      fs.mkdirSync(path.dirname(h.unifiedFlagPath), { recursive: true });
      fs.writeFileSync(h.unifiedFlagPath, '', 'utf8');
      h.setAppStorageUser('same@example.com');

      snapshotCurrentAccount({
        accountsFile: h.accountsFile,
        appSupportDir: h.appSupportDir,
        profile: { email: 'same@example.com' },
        readSecretFn: h.readSecretFn,
        unifiedFlagPath: h.unifiedFlagPath,
      });

      // 随后旧版凭据缺失，只剩新版凭据再次保存，不应清空之前保存的 keychainSecret
      h.keyring.delete('antigravity');
      const uniSameV2 = makeSecret('same@example.com', { unified: true, tokenSuffix: 'same-uni-v2' });
      h.keyring.set('antigravity-unified', uniSameV2);
      const after = snapshotCurrentAccount({
        accountsFile: h.accountsFile,
        appSupportDir: h.appSupportDir,
        profile: { email: 'same@example.com' },
        readSecretFn: h.readSecretFn,
        unifiedFlagPath: h.unifiedFlagPath,
      });
      assert.equal(after.keychainSecret, legSame);
      assert.equal(after.unifiedKeychainSecret, uniSameV2);

      // 还原时两处槽位均同步写入并保持标记文件存在
      h.keyring.clear();
      fs.unlinkSync(h.unifiedFlagPath);
      applyAccountSnapshot({
        accountId: 'same@example.com',
        accountsFile: h.accountsFile,
        appSupportDir: h.appSupportDir,
        readSecretFn: h.readSecretFn,
        writeSecretFn: h.writeSecretFn,
        deleteSecretFn: h.deleteSecretFn,
        unifiedFlagPath: h.unifiedFlagPath,
      });
      assert.equal(h.keyring.get('antigravity'), legSame);
      assert.equal(h.keyring.get('antigravity-unified'), uniSameV2);
      assert.equal(fs.existsSync(h.unifiedFlagPath), true);
    } finally {
      h.cleanup();
    }
  }

  // 4. 两套凭据属于不同账号：按实际归属分别落盘，严禁串号
  {
    const h = createHarness();
    try {
      const legA = makeSecret('a@example.com', { unified: false, tokenSuffix: 'a-leg' });
      const uniB = makeSecret('b@example.com', { unified: true, tokenSuffix: 'b-uni' });
      h.keyring.set('antigravity', legA);
      h.keyring.set('antigravity-unified', uniB);
      fs.mkdirSync(path.dirname(h.unifiedFlagPath), { recursive: true });
      fs.writeFileSync(h.unifiedFlagPath, '', 'utf8');
      h.setAppStorageUser('b@example.com');

      const saved = snapshotCurrentAccount({
        accountsFile: h.accountsFile,
        appSupportDir: h.appSupportDir,
        profile: { email: 'b@example.com', planName: 'Pro' },
        readSecretFn: h.readSecretFn,
        unifiedFlagPath: h.unifiedFlagPath,
      });
      assert.equal(saved.email, 'b@example.com');
      const store = readAccountsStore(h.accountsFile);
      assert.equal(store.accounts.length, 2);
      const accA = store.accounts.find((x) => x.email === 'a@example.com');
      const accB = store.accounts.find((x) => x.email === 'b@example.com');
      assert.equal(accA?.keychainSecret, legA);
      assert.equal(accA?.unifiedKeychainSecret, undefined);
      assert.equal(accA?.planName, undefined);
      assert.equal(accB?.unifiedKeychainSecret, uniB);
      assert.equal(accB?.keychainSecret, undefined);
      assert.equal(accB?.planName, 'Pro');
    } finally {
      h.cleanup();
    }
  }

  // 5. 已被旧版污染的历史快照切换：自动清洗异账号 appStorageAuth / credentialUserScope
  {
    const h = createHarness();
    try {
      const legA = makeSecret('a@example.com', { unified: false, tokenSuffix: 'a-clean' });
      writeAccountsStore(h.accountsFile, {
        version: 1,
        accounts: [
          {
            id: 'a@example.com',
            email: 'a@example.com',
            keychainSecret: legA,
            credentialUserScope: 'polluted-scope-of-b',
            appStorageAuth: {
              'agy.onboarding.lastLoginUsername': '"b@example.com"',
              'jetski.onboarding.lastLoginUsername': '"b@example.com"',
            },
          },
        ],
      });
      fs.writeFileSync(path.join(h.appSupportDir, 'credential-user-scope'), 'old-scope', 'utf8');
      applyAccountSnapshot({
        accountId: 'a@example.com',
        accountsFile: h.accountsFile,
        appSupportDir: h.appSupportDir,
        readSecretFn: h.readSecretFn,
        writeSecretFn: h.writeSecretFn,
        deleteSecretFn: h.deleteSecretFn,
        unifiedFlagPath: h.unifiedFlagPath,
      });
      assert.equal(fs.existsSync(path.join(h.appSupportDir, 'credential-user-scope')), false);
      const appJson = JSON.parse(fs.readFileSync(path.join(h.appSupportDir, 'app_storage.json'), 'utf8'));
      assert.equal(appJson['agy.onboarding.lastLoginUsername'], 'a@example.com');
    } finally {
      h.cleanup();
    }
  }

  // 6. 登录新号：先完整保存再清两套凭据与标记文件；保存失败时禁止清凭据
  {
    const h = createHarness();
    try {
      const uniA = makeSecret('newlogin@example.com', { unified: true, tokenSuffix: 'nl-a' });
      h.keyring.set('antigravity', makeSecret('old@example.com', { unified: false, tokenSuffix: 'nl-old' }));
      h.keyring.set('antigravity-unified', uniA);
      fs.mkdirSync(path.dirname(h.unifiedFlagPath), { recursive: true });
      fs.writeFileSync(h.unifiedFlagPath, '', 'utf8');
      h.setAppStorageUser('newlogin@example.com');

      // 6a. 模拟 accounts.json 损坏 -> 保存失败时必须抛错，不得退出客户端也不得清理凭据
      fs.writeFileSync(h.accountsFile, '{corrupted-json', 'utf8');
      let quitCalled = false;
      await assert.rejects(
        () =>
          prepareNewAccountWithRestart({
            accountsFile: h.accountsFile,
            appSupportDir: h.appSupportDir,
            platform: 'win32',
            currentProfile: { email: 'newlogin@example.com' },
            readSecretFn: h.readSecretFn,
            deleteSecretFn: h.deleteSecretFn,
            unifiedFlagPath: h.unifiedFlagPath,
            quitFn: async () => {
              quitCalled = true;
              return true;
            },
            launchFn: () => ({ launched: true }),
            waitLaunchFn: async () => true,
          }),
        /无法读取已有账号快照/
      );
      assert.equal(quitCalled, false);
      assert.equal(h.keyring.get('antigravity-unified'), uniA);
      assert.equal(fs.existsSync(h.unifiedFlagPath), true);

      // 6b. 修复 accounts.json 后正常执行登录新号 -> 先落盘再同时清除两处凭据与标记文件
      fs.unlinkSync(h.accountsFile);
      const saved = await prepareNewAccountWithRestart({
        accountsFile: h.accountsFile,
        appSupportDir: h.appSupportDir,
        platform: 'win32',
        currentProfile: { email: 'newlogin@example.com' },
        readSecretFn: h.readSecretFn,
        deleteSecretFn: h.deleteSecretFn,
        unifiedFlagPath: h.unifiedFlagPath,
        quitFn: async () => true,
        launchFn: () => ({ launched: true }),
        waitLaunchFn: async () => true,
      });
      assert.equal(saved?.email, 'newlogin@example.com');
      assert.equal(h.keyring.has('antigravity'), false);
      assert.equal(h.keyring.has('antigravity-unified'), false);
      assert.equal(fs.existsSync(h.unifiedFlagPath), false);

      // 6c. 本就未登录时允许直接清理进入登录页
      const signedOutRes = await prepareNewAccountWithRestart({
        accountsFile: h.accountsFile,
        appSupportDir: h.appSupportDir,
        platform: 'win32',
        currentProfile: null,
        readSecretFn: h.readSecretFn,
        deleteSecretFn: h.deleteSecretFn,
        unifiedFlagPath: h.unifiedFlagPath,
        quitFn: async () => true,
        launchFn: () => ({ launched: true }),
        waitLaunchFn: async () => true,
      });
      assert.equal(signedOutRes, null);
    } finally {
      h.cleanup();
    }
  }

  // 7. 凭据切换写入失败回滚：第二步失败时自动恢复原两套凭据与标记文件
  {
    const h = createHarness();
    try {
      const origLegacy = makeSecret('orig@example.com', { unified: false, tokenSuffix: 'orig-l' });
      const origUnified = makeSecret('orig@example.com', { unified: true, tokenSuffix: 'orig-u' });
      const targetLegacy = makeSecret('target@example.com', { unified: false, tokenSuffix: 'tgt-l' });
      h.keyring.set('antigravity', origLegacy);
      h.keyring.set('antigravity-unified', origUnified);
      fs.mkdirSync(path.dirname(h.unifiedFlagPath), { recursive: true });
      fs.writeFileSync(h.unifiedFlagPath, '', 'utf8');

      writeAccountsStore(h.accountsFile, {
        version: 1,
        accounts: [{ id: 'target@example.com', email: 'target@example.com', keychainSecret: targetLegacy }],
      });

      // 切到 legacy-only 时会先写 antigravity，再删 antigravity-unified；让删除 antigravity-unified 抛错触发回滚
      h.setFailOn('antigravity-unified');
      assert.throws(
        () =>
          applyAccountSnapshot({
            accountId: 'target@example.com',
            accountsFile: h.accountsFile,
            appSupportDir: h.appSupportDir,
            readSecretFn: h.readSecretFn,
            writeSecretFn: h.writeSecretFn,
            deleteSecretFn: h.deleteSecretFn,
            unifiedFlagPath: h.unifiedFlagPath,
          }),
        /mock delete failure/
      );
      h.setFailOn('');
      assert.equal(h.keyring.get('antigravity'), origLegacy);
      assert.equal(h.keyring.get('antigravity-unified'), origUnified);
      assert.equal(fs.existsSync(h.unifiedFlagPath), true);
    } finally {
      h.cleanup();
    }
  }

  // 8. 切换后真实邮箱核验逻辑（GetUserStatus 结果比对）
  {
    const t0 = 1_700_000_000_000;
    assert.equal(
      evaluatePostSwitchEmailCheck({ expectedEmail: 'target@example.com', observedEmail: '', now: t0 }).status,
      'pending'
    );
    assert.equal(
      evaluatePostSwitchEmailCheck({
        expectedEmail: 'target@example.com',
        observedEmail: 'TARGET@example.com',
        now: t0,
      }).status,
      'matched'
    );
    const firstMismatch = evaluatePostSwitchEmailCheck({
      expectedEmail: 'target@example.com',
      observedEmail: 'still-old@example.com',
      mismatchObservedAt: 0,
      now: t0,
    });
    assert.equal(firstMismatch.status, 'mismatch_pending');
    assert.equal(firstMismatch.mismatchObservedAt, t0);

    const confirmedMismatch = evaluatePostSwitchEmailCheck({
      expectedEmail: 'target@example.com',
      observedEmail: 'still-old@example.com',
      mismatchObservedAt: firstMismatch.mismatchObservedAt,
      now: t0 + 2_600,
    });
    assert.equal(confirmedMismatch.status, 'mismatch');
    assert.match(confirmedMismatch.reason, /target@example\.com/);
    assert.match(confirmedMismatch.reason, /still-old@example\.com/);
  }

  // 9. clearCurrentAccountAuth 直接调用确认清净两处槽位与标记文件
  {
    const h = createHarness();
    try {
      h.keyring.set('antigravity', makeSecret('x@example.com', { tokenSuffix: 'x1' }));
      h.keyring.set('antigravity-unified', makeSecret('y@example.com', { unified: true, tokenSuffix: 'y1' }));
      fs.mkdirSync(path.dirname(h.unifiedFlagPath), { recursive: true });
      fs.writeFileSync(h.unifiedFlagPath, '', 'utf8');
      clearCurrentAccountAuth({
        appSupportDir: h.appSupportDir,
        deleteSecretFn: h.deleteSecretFn,
        unifiedFlagPath: h.unifiedFlagPath,
      });
      assert.equal(h.keyring.size, 0);
      assert.equal(fs.existsSync(h.unifiedFlagPath), false);
    } finally {
      h.cleanup();
    }
  }

  // 10. 非激活槽位为无邮箱匿名凭据时，不得误挂到当前激活账号
  {
    const h = createHarness();
    try {
      const uniB = makeSecret('b@example.com', { unified: true, tokenSuffix: 'anon-b' });
      h.keyring.set('antigravity', 'opaque-legacy-token-without-email');
      h.keyring.set('antigravity-unified', uniB);
      fs.mkdirSync(path.dirname(h.unifiedFlagPath), { recursive: true });
      fs.writeFileSync(h.unifiedFlagPath, '', 'utf8');
      h.setAppStorageUser('b@example.com');

      const saved = snapshotCurrentAccount({
        accountsFile: h.accountsFile,
        appSupportDir: h.appSupportDir,
        profile: { email: 'b@example.com' },
        readSecretFn: h.readSecretFn,
        unifiedFlagPath: h.unifiedFlagPath,
      });
      assert.equal(saved.unifiedKeychainSecret, uniB);
      assert.equal(saved.keychainSecret, undefined);
    } finally {
      h.cleanup();
    }
  }

  // 11. 删除统一会话标记文件失败时必须抛错并完整回滚两处凭据
  {
    const h = createHarness();
    try {
      const origLegacy = makeSecret('orig@example.com', { unified: false, tokenSuffix: 'flg-orig-l' });
      const origUnified = makeSecret('orig@example.com', { unified: true, tokenSuffix: 'flg-orig-u' });
      const targetLegacy = makeSecret('target@example.com', { unified: false, tokenSuffix: 'flg-tgt-l' });
      h.keyring.set('antigravity', origLegacy);
      h.keyring.set('antigravity-unified', origUnified);
      // 用目录占用 unifiedFlagPath，使 unlinkSync 真实抛错触发回滚
      fs.mkdirSync(h.unifiedFlagPath, { recursive: true });

      writeAccountsStore(h.accountsFile, {
        version: 1,
        accounts: [{ id: 'target@example.com', email: 'target@example.com', keychainSecret: targetLegacy }],
      });
      assert.throws(() =>
        applyAccountSnapshot({
          accountId: 'target@example.com',
          accountsFile: h.accountsFile,
          appSupportDir: h.appSupportDir,
          readSecretFn: h.readSecretFn,
          writeSecretFn: h.writeSecretFn,
          deleteSecretFn: h.deleteSecretFn,
          unifiedFlagPath: h.unifiedFlagPath,
        })
      );
      assert.equal(h.keyring.get('antigravity'), origLegacy);
      assert.equal(h.keyring.get('antigravity-unified'), origUnified);
    } finally {
      h.cleanup();
    }
  }
}
