import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  CORE_PLUGINS_DIR,
  DEFAULT_TIMEOUT_MS,
  MAX_OUTPUT_BYTES,
  listPluginTools,
  resolvePluginTool,
  runPluginTool,
} from '../src/infra/plugin-tools.mjs';

function makeTempWorkspace() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'relie-plugin-tools-'));
}

function writeTool(workspace, plugin, tool, content) {
  const filePath = path.join(workspace, 'plugins', plugin, 'tools', tool);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
  return filePath;
}

describe('listPluginTools', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = makeTempWorkspace();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('returns core (relie-core/plugins) tools even for an empty/invalid workspace', () => {
    const core = listPluginTools('');
    const refs = core.map((t) => t.ref);
    assert.ok(refs.includes('github-pr/pr-watch.mjs'), `expected github-pr/pr-watch.mjs, got: ${refs.join(', ')}`);
    assert.ok(refs.includes('jira/jira-watch.mjs'), `expected jira/jira-watch.mjs, got: ${refs.join(', ')}`);
    assert.ok(core.find((t) => t.ref === 'github-pr/pr-watch.mjs')?.runnable === true);

    assert.deepEqual(listPluginTools(null), core);
    assert.deepEqual(listPluginTools(undefined), core);
    // A valid workspace with no plugins/ dir adds nothing on top of the core tools.
    assert.deepEqual(listPluginTools(tmpDir), core);
  });

  it('discovers plugins/*/tools/* and marks only .mjs files as runnable', () => {
    const mjsPath = writeTool(tmpDir, 'alpha', 'run.mjs', 'console.log("ok");\n');
    const ps1Path = writeTool(tmpDir, 'alpha', 'helper.ps1', 'Write-Output "ps1"\n');
    const pyPath = writeTool(tmpDir, 'beta', 'extract.py', 'print("py")\n');
    const jsPath = writeTool(tmpDir, 'beta', 'legacy.js', 'console.log("js");\n');

    // Non-tool entries that must be ignored
    fs.writeFileSync(path.join(tmpDir, 'plugins', 'stray-file.mjs'), '// ignore');
    fs.mkdirSync(path.join(tmpDir, 'plugins', 'alpha', 'tools', 'nested'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'plugins', 'alpha', 'tools', 'nested', 'sub.mjs'), '// ignore');
    fs.mkdirSync(path.join(tmpDir, 'plugins', 'no-tools', 'skills'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'plugins', 'tools-is-file'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'plugins', 'tools-is-file', 'tools'), 'not a dir');

    const tools = listPluginTools(tmpDir);
    const workspaceTools = tools.filter((t) => t.path.startsWith(tmpDir));
    assert.deepEqual(workspaceTools, [
      {
        plugin: 'alpha',
        tool: 'helper.ps1',
        ref: 'alpha/helper.ps1',
        path: ps1Path,
        runnable: false,
      },
      {
        plugin: 'alpha',
        tool: 'run.mjs',
        ref: 'alpha/run.mjs',
        path: mjsPath,
        runnable: true,
      },
      {
        plugin: 'beta',
        tool: 'extract.py',
        ref: 'beta/extract.py',
        path: pyPath,
        runnable: false,
      },
      {
        plugin: 'beta',
        tool: 'legacy.js',
        ref: 'beta/legacy.js',
        path: jsPath,
        runnable: false,
      },
    ]);

    // Core (relie-core/plugins) tools are merged in alongside workspace tools.
    const refs = tools.map((t) => t.ref);
    assert.ok(refs.includes('github-pr/pr-watch.mjs'));
    assert.ok(refs.includes('jira/jira-watch.mjs'));
  });

  it('marks .ps1/.py workspace tools non-runnable alongside .mjs runnable tools', () => {
    writeTool(tmpDir, 'brief', 'brief.ps1', 'Write-Output "brief"\n');
    writeTool(tmpDir, 'documents', 'pdf_extractor.py', 'print("pdf")\n');
    writeTool(tmpDir, 'documents', 'inspect.mjs', 'console.log("inspect");\n');

    const tools = listPluginTools(tmpDir);
    const brief = tools.find((t) => t.ref === 'brief/brief.ps1');
    assert.ok(brief);
    assert.equal(brief.plugin, 'brief');
    assert.equal(brief.tool, 'brief.ps1');
    assert.equal(brief.runnable, false);

    const pdf = tools.find((t) => t.ref === 'documents/pdf_extractor.py');
    assert.ok(pdf);
    assert.equal(pdf.runnable, false);

    const inspect = tools.find((t) => t.ref === 'documents/inspect.mjs');
    assert.ok(inspect);
    assert.equal(inspect.runnable, true);
  });
});

describe('resolvePluginTool', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = makeTempWorkspace();
    writeTool(tmpDir, 'demo', 'hello.mjs', 'console.log("hi");\n');
    writeTool(tmpDir, 'demo', 'script.ps1', 'Write-Host "hi"\n');
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('resolves valid plugin/tool.mjs inside plugins/', () => {
    const resolved = resolvePluginTool(tmpDir, 'demo/hello.mjs');
    assert.equal(resolved, path.join(tmpDir, 'plugins', 'demo', 'tools', 'hello.mjs'));
  });

  it('falls back to relie-core/plugins for built-in tools not defined in the workspace', () => {
    const resolved = resolvePluginTool(tmpDir, 'github-pr/pr-watch.mjs');
    assert.equal(resolved, path.join(CORE_PLUGINS_DIR, 'github-pr', 'tools', 'pr-watch.mjs'));
  });

  it('prefers the workspace copy when both workspace and core define the same ref', () => {
    writeTool(tmpDir, 'github-pr', 'pr-watch.mjs', '// workspace override\n');
    const resolved = resolvePluginTool(tmpDir, 'github-pr/pr-watch.mjs');
    assert.equal(resolved, path.join(tmpDir, 'plugins', 'github-pr', 'tools', 'pr-watch.mjs'));
  });

  it('throws on non-.mjs files', () => {
    for (const ref of [
      'demo/script.ps1',
      'demo/tool.py',
      'demo/tool.js',
      'demo/tool.cjs',
      'demo/tool.MJS',
      'demo/tool',
      'demo/.mjs',
    ]) {
      assert.throws(() => resolvePluginTool(tmpDir, ref), /mjs/i, `Expected throw for ${ref}`);
    }
  });

  it('throws on paths outside plugins/ or invalid refs', () => {
    for (const ref of [
      '../outside.mjs',
      '../../outside.mjs',
      'demo/../../outside.mjs',
      '..\\outside.mjs',
      'demo\\..\\..\\outside.mjs',
      '/tmp/outside.mjs',
      '\\tmp\\outside.mjs',
      'C:\\outside.mjs',
      'plugins/demo/tools/hello.mjs',
      'demo/nested/hello.mjs',
      './demo/hello.mjs',
      'demo/./hello.mjs',
      'just-a-file.mjs',
      '',
      '   ',
      'demo/bad\0.mjs',
    ]) {
      assert.throws(() => resolvePluginTool(tmpDir, ref), Error, `Expected throw for ${ref}`);
    }

    assert.throws(() => resolvePluginTool('', 'demo/hello.mjs'), Error);
    assert.throws(() => resolvePluginTool(null, 'demo/hello.mjs'), Error);
  });

  it('blocks symlink escapes outside plugins/ when symlink creation is supported', () => {
    const outsideFile = path.join(tmpDir, 'outside.mjs');
    fs.writeFileSync(outsideFile, 'console.log("escaped");\n');
    const linkPath = path.join(tmpDir, 'plugins', 'demo', 'tools', 'escape.mjs');

    let symlinkCreated = false;
    try {
      fs.symlinkSync(outsideFile, linkPath);
      symlinkCreated = true;
    } catch {
      // Windows without Developer Mode/admin cannot create symlinks; skip symlink assertion cleanly.
    }

    if (symlinkCreated) {
      assert.throws(() => resolvePluginTool(tmpDir, 'demo/escape.mjs'), /outside plugins/i);
      const listed = listPluginTools(tmpDir).find((t) => t.ref === 'demo/escape.mjs');
      assert.equal(listed?.runnable, false);
    }
  });
});

describe('runPluginTool', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = makeTempWorkspace();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('runs a real .mjs tool with args, cwd, and env and returns {ok, code, output}', async () => {
    writeTool(
      tmpDir,
      'runner',
      'echo.mjs',
      [
        'console.log(JSON.stringify({',
        '  args: process.argv.slice(2),',
        '  cwd: process.cwd(),',
        '  custom: process.env.RELIE_TEST_VAR ?? null,',
        '}));',
        'console.error("stderr-line");',
      ].join('\n'),
    );

    const customCwd = path.join(tmpDir, 'workdir');
    fs.mkdirSync(customCwd);

    const res = await runPluginTool({
      workspace: tmpDir,
      ref: 'runner/echo.mjs',
      args: ['--one', 'two'],
      cwd: customCwd,
      env: { ...process.env, RELIE_TEST_VAR: 'hello-env' },
    });

    assert.equal(res.ok, true);
    assert.equal(res.code, 0);
    const lines = res.output.trim().split(/\r?\n/);
    const payload = JSON.parse(lines[0]);
    assert.deepEqual(payload.args, ['--one', 'two']);
    assert.equal(fs.realpathSync(payload.cwd), fs.realpathSync(customCwd));
    assert.equal(payload.custom, 'hello-env');
    assert.equal(lines[1], 'stderr-line');
  });

  it('returns ok:false and exit code on non-zero exit', async () => {
    writeTool(
      tmpDir,
      'runner',
      'fail.mjs',
      'console.error("boom"); process.exit(3);\n',
    );

    const res = await runPluginTool({
      workspace: tmpDir,
      ref: 'runner/fail.mjs',
    });

    assert.equal(res.ok, false);
    assert.equal(res.code, 3);
    assert.match(res.output, /boom/);
  });

  it('kills a hanging .mjs tool on timeout and returns ok:false', async () => {
    writeTool(
      tmpDir,
      'runner',
      'hang.mjs',
      'console.log("started"); setInterval(() => {}, 1000);\n',
    );

    const start = Date.now();
    const res = await runPluginTool({
      workspace: tmpDir,
      ref: 'runner/hang.mjs',
      timeoutMs: 80,
    });
    const elapsed = Date.now() - start;

    assert.equal(res.ok, false);
    assert.notEqual(res.code, 0);
    assert.ok(elapsed < 5000, `Expected quick timeout kill, took ${elapsed}ms`);
  });

  it('caps combined output at 64KB (including multi-byte UTF-8)', async () => {
    assert.equal(MAX_OUTPUT_BYTES, 64 * 1024);
    writeTool(
      tmpDir,
      'runner',
      'noisy.mjs',
      [
        'process.stdout.write("A".repeat(70000));',
        'process.stderr.write("B".repeat(20000));',
      ].join('\n'),
    );

    const asciiRes = await runPluginTool({
      workspace: tmpDir,
      ref: 'runner/noisy.mjs',
    });

    assert.equal(asciiRes.ok, true);
    assert.equal(asciiRes.code, 0);
    assert.equal(Buffer.byteLength(asciiRes.output, 'utf8'), MAX_OUTPUT_BYTES);

    writeTool(
      tmpDir,
      'runner',
      'noisy-utf8.mjs',
      'process.stdout.write("😀".repeat(25000));\n',
    );

    const utf8Res = await runPluginTool({
      workspace: tmpDir,
      ref: 'runner/noisy-utf8.mjs',
    });

    assert.equal(utf8Res.ok, true);
    assert.ok(Buffer.byteLength(utf8Res.output, 'utf8') <= MAX_OUTPUT_BYTES);
    assert.ok(Buffer.byteLength(utf8Res.output, 'utf8') >= MAX_OUTPUT_BYTES - 4);
    assert.ok(!utf8Res.output.endsWith('\uFFFD'));
  });

  it('spawns process.execPath with [path, ...args] and {shell:false} without windowsHide', async () => {
    assert.equal(DEFAULT_TIMEOUT_MS, 300_000);
    const toolPath = writeTool(tmpDir, 'mocked', 'tool.mjs', '// mocked\n');

    let captured = null;
    const mockSpawn = (cmd, spawnArgs, opts) => {
      captured = { cmd, spawnArgs, opts };
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => true;

      queueMicrotask(() => {
        child.stdout.emit('data', Buffer.from('mock-out'));
        child.emit('close', 0);
      });
      return child;
    };

    const customEnv = { FOO: 'bar' };
    const res = await runPluginTool({
      workspace: tmpDir,
      ref: 'mocked/tool.mjs',
      args: ['arg1', 42],
      cwd: tmpDir,
      env: customEnv,
      spawn: mockSpawn,
    });

    assert.equal(res.ok, true);
    assert.equal(res.code, 0);
    assert.equal(res.output, 'mock-out');
    assert.equal(captured.cmd, process.execPath);
    assert.deepEqual(captured.spawnArgs, [toolPath, 'arg1', '42']);
    assert.equal(captured.opts.shell, false);
    assert.equal('windowsHide' in captured.opts, false);
    assert.equal(captured.opts.cwd, tmpDir);
    assert.deepEqual(captured.opts.env, customEnv);
  });

  it('resolves and runs a core plugin tool when the workspace does not define it', async () => {
    let captured = null;
    const mockSpawn = (cmd, spawnArgs, opts) => {
      captured = { cmd, spawnArgs, opts };
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => true;
      queueMicrotask(() => {
        child.stdout.emit('data', Buffer.from('core-out'));
        child.emit('close', 0);
      });
      return child;
    };

    const res = await runPluginTool({
      workspace: tmpDir,
      ref: 'github-pr/pr-watch.mjs',
      args: ['--repo-root', '/repo', '--pr', '1'],
      spawn: mockSpawn,
    });

    assert.equal(res.ok, true);
    assert.equal(res.output, 'core-out');
    assert.equal(captured.cmd, process.execPath);
    assert.deepEqual(captured.spawnArgs, [
      path.join(CORE_PLUGINS_DIR, 'github-pr', 'tools', 'pr-watch.mjs'),
      '--repo-root',
      '/repo',
      '--pr',
      '1',
    ]);
    assert.equal(captured.opts.shell, false);
  });

  it('rejects non-.mjs or outside-plugins refs before calling spawn', async () => {
    let called = false;
    const mockSpawn = () => {
      called = true;
      return new EventEmitter();
    };

    await assert.rejects(
      () => runPluginTool({ workspace: tmpDir, ref: 'brief/brief.ps1', spawn: mockSpawn }),
      /mjs/i,
    );
    await assert.rejects(
      () => runPluginTool({ workspace: tmpDir, ref: '../escape.mjs', spawn: mockSpawn }),
      /outside plugins/i,
    );
    assert.equal(called, false);
  });

  it('calls kill on timeout and settles cleanly even if mock child ignores kill', async () => {
    writeTool(tmpDir, 'mocked', 'hang.mjs', '// hang\n');

    let killCalls = 0;
    const mockSpawn = () => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {
        killCalls += 1;
        return true;
      };
      return child;
    };

    const res = await runPluginTool({
      workspace: tmpDir,
      ref: 'mocked/hang.mjs',
      timeoutMs: 25,
      spawn: mockSpawn,
    });

    assert.ok(killCalls >= 1);
    assert.equal(res.ok, false);
    assert.equal(res.code, null);
  });

  it('handles spawn error events cleanly', async () => {
    writeTool(tmpDir, 'mocked', 'err.mjs', '// err\n');

    const mockSpawn = () => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => true;
      queueMicrotask(() => {
        child.emit('error', new Error('spawn ENOENT'));
      });
      return child;
    };

    const res = await runPluginTool({
      workspace: tmpDir,
      ref: 'mocked/err.mjs',
      spawn: mockSpawn,
    });

    assert.equal(res.ok, false);
    assert.equal(res.code, null);
    assert.match(res.output, /ENOENT/);
  });
});
