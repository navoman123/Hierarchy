import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  checkLuauFile,
  checkRobloxInvariants,
  isRobloxLuauTask,
  ROBLOX_LUAU_GUARDRAILS,
} from '../server/swarm/luau_checker.js';
import {
  buildBatchUpsertLuau,
  encodeLuauLongString,
  inferScriptClassName,
  pushLuauFilesToStudio,
  resolveStudioTargetSegments,
} from '../server/studio/studio_sync.js';
import { buildWorkerPromptEnvelope, SwarmRunner } from '../server/swarm/swarm_runner.js';
import { handleToolCall } from '../server/mcp/hierarchy_mcp.js';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('luau_checker catches numeric unions, ReverbSoundEffect.PreDelay, invalid Octave, and deprecated APIs', () => {
  const dir = makeTempDir('luau-bad-');
  try {
    const file = path.join(dir, 'BadAudio.lua');
    fs.writeFileSync(
      file,
      [
        '--!strict',
        'export type Tier = 1 | 2 | 3',
        'local r = Instance.new("ReverbSoundEffect")',
        'r.PreDelay = 0.03',
        'local p = Instance.new("PitchShiftSoundEffect")',
        'p.Octave = 0',
        'local bv = Instance.new("BodyVelocity")',
        'local att = Instance.new("Attachment")',
        'att.Parent = worldFolder',
        'wait(1)',
        'return { r = r, p = p, bv = bv, att = att }',
      ].join('\n'),
      'utf8',
    );
    const inv = checkRobloxInvariants(file);
    assert.ok(inv.length >= 5, `Expected >=5 invariant errors, got ${inv.length}`);
    const full = checkLuauFile(file);
    assert.equal(full.ok, false);
    const joined = full.errors.map((e) => e.message).join('\n');
    assert.match(joined, /Numeric literal union|Expected type/i);
    assert.match(joined, /PreDelay/i);
    assert.match(joined, /Octave/i);
    assert.match(joined, /BodyVelocity|wait/i);
    assert.match(joined, /Attachment.*Folder/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('luau_checker passes clean strict Roblox Luau file', () => {
  const dir = makeTempDir('luau-good-');
  try {
    const file = path.join(dir, 'CleanModule.lua');
    fs.writeFileSync(
      file,
      [
        '--!strict',
        'local CleanModule = {}',
        'function CleanModule:Add(a: number, b: number): number',
        '\treturn a + b',
        'end',
        'return CleanModule',
      ].join('\n'),
      'utf8',
    );
    const res = checkLuauFile(file);
    assert.equal(res.ok, true, `Unexpected errors: ${JSON.stringify(res.errors)}`);
    assert.equal(res.errors.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildWorkerPromptEnvelope auto-injects ROBLOX_LUAU_GUARDRAILS only for Roblox/Luau tasks', () => {
  assert.equal(isRobloxLuauTask('Edit ServerScriptService/Services/RAMService.lua'), true);
  assert.equal(isRobloxLuauTask('Fix CSS padding in web/index.html'), false);

  const robloxEnv = buildWorkerPromptEnvelope({
    task: { title: 'Draft RAMService', prompt: 'Create ServerScriptService/Services/RAMService.lua' },
  });
  assert.ok(robloxEnv.system.includes(ROBLOX_LUAU_GUARDRAILS));

  const webEnv = buildWorkerPromptEnvelope({
    task: { title: 'Fix CSS', prompt: 'Adjust button padding in web/styles/frame.css' },
  });
  assert.equal(webEnv.system.includes(ROBLOX_LUAU_GUARDRAILS), false);
});

test('SwarmRunner forwards reasoning variant and auto-self-heals Luau syntax errors in 1 retry', async () => {
  const dir = makeTempDir('luau-heal-');
  const targetFile = path.join(dir, 'HealMe.lua');
  const calls = [];
  const fakeHost = {
    async createSession() {
      return { id: 'ses_heal_1' };
    },
    async runPrompt(opts) {
      calls.push({ variant: opts.variant, prompt: opts.prompt });
      if (calls.length === 1) {
        fs.writeFileSync(
          targetFile,
          '--!strict\nlocal r = Instance.new("ReverbSoundEffect")\nr.PreDelay = 0.05\nreturn r\n',
          'utf8',
        );
        return { text: 'Created HealMe.lua' };
      }
      // Second call is the automated self-heal pass!
      fs.writeFileSync(
        targetFile,
        '--!strict\nlocal r = Instance.new("ReverbSoundEffect")\nr.DecayTime = 1.2\nreturn r\n',
        'utf8',
      );
      return { text: 'Fixed PreDelay error in HealMe.lua' };
    },
  };

  try {
    const runner = new SwarmRunner({
      host: fakeHost,
      projectManager: {
        async getProject() {
          return { id: 'test', path: dir };
        },
      },
      enableVerificationGate: true,
    });
    const res = await runner.runSwarm({
      projectId: 'test',
      prompt: `Create ${targetFile}`,
      tasks: [
        {
          title: 'Create HealMe.lua',
          prompt: `Create ${targetFile}`,
          modelFamily: 'deepseek',
          reasoningEffort: 'medium',
          writeFiles: [targetFile],
        },
      ],
    });
    assert.equal(calls.length, 2, 'Expected initial run + 1 auto-self-heal retry');
    assert.equal(calls[0].variant, 'medium');
    assert.match(calls[1].prompt, /PreDelay/);
    assert.equal(res.workers[0].verification.ok, true);
    assert.equal(res.workers[0].verification.selfHealed, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('MCP async soft-deadline returns jobId without aborting and hierarchy_job_status collects final result', async () => {
  const dir = makeTempDir('mcp-async-');
  const fakeRunner = {
    async runSwarm() {
      await new Promise((r) => setTimeout(r, 120));
      return {
        ok: true,
        swarmId: 'swarm_async_1',
        status: 'done',
        summary: 'Finished cleanly after soft deadline',
        workers: [{ workerId: 'w1', taskId: 't1', modelFamily: 'deepseek', status: 'done', summary: 'All done' }],
        totalWorkers: 1,
        deepseekCount: 1,
        emberCount: 0,
        usdSaved: 0.5,
        durationMs: 120,
      };
    },
  };

  try {
    const started = await handleToolCall(
      'hierarchy_delegate_deepseek',
      {
        prompt: 'Long running bounded task',
        background: true,
      },
      { home: dir, swarmRunner: fakeRunner, execute: true },
    );
    assert.equal(started.ok, true);
    assert.equal(started.status, 'running');
    assert.ok(started.jobId);

    const collected = await handleToolCall('hierarchy_job_status', {
      jobId: started.jobId,
      waitSeconds: 5,
    });
    assert.equal(collected.ok, true);
    assert.equal(collected.status, 'done');
    assert.match(collected.summary, /All done|Finished cleanly/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('studio_sync infers paths/classes, blocks invalid Luau, and pushes valid files in 1 batched call', async () => {
  assert.equal(inferScriptClassName('Bootstrap.server.lua'), 'Script');
  assert.equal(inferScriptClassName('ClientBootstrap.client.lua'), 'LocalScript');
  assert.equal(inferScriptClassName('RAMService.lua'), 'ModuleScript');
  assert.deepEqual(
    resolveStudioTargetSegments('/tmp/scratch/StarterPlayerScripts/Controllers/OpticHUD.lua'),
    ['StarterPlayer', 'StarterPlayerScripts', 'Controllers', 'OpticHUD'],
  );
  assert.equal(encodeLuauLongString('local a = [==[hi]==]'), '[===[local a = [==[hi]==]]===]');

  const dir = makeTempDir('studio-push-');
  try {
    const svcDir = path.join(dir, 'ServerScriptService', 'Services');
    fs.mkdirSync(svcDir, { recursive: true });
    const goodFile = path.join(svcDir, 'DemoService.lua');
    fs.writeFileSync(goodFile, '--!strict\nlocal M = {}\nreturn M\n', 'utf8');

    const rpcCalls = [];
    const mockRpc = async (calls) => {
      rpcCalls.push(...calls);
      if (calls[0].name === 'list_roblox_studios') {
        return [JSON.stringify({ studios: [{ id: 'studio-123', name: 'TestPlace' }] })];
      }
      return ['ServerScriptService.Services.DemoService'];
    };

    const res = await pushLuauFilesToStudio({
      files: [goodFile],
      rpcRunner: mockRpc,
    });
    assert.equal(res.ok, true);
    assert.equal(res.studioId, 'studio-123');
    assert.equal(res.pushedCount, 1);
    assert.equal(res.pushed[0].target, 'ServerScriptService/Services/DemoService');
    assert.equal(res.pushed[0].className, 'ModuleScript');
    assert.equal(rpcCalls.length, 2);
    assert.equal(rpcCalls[1].name, 'execute_luau');
    assert.ok(buildBatchUpsertLuau([{ segments: ['ServerScriptService', 'Demo'], className: 'ModuleScript', source: 'return {}' }]).includes('upsertScript'));

    // Bad Luau must abort push before touching Studio!
    const badFile = path.join(svcDir, 'Broken.lua');
    fs.writeFileSync(badFile, '--!strict\nexport type X = 1 | 2\nreturn {}\n', 'utf8');
    let calledOnBad = false;
    const blocked = await pushLuauFilesToStudio({
      files: [badFile],
      rpcRunner: async () => {
        calledOnBad = true;
        return [''];
      },
    });
    assert.equal(blocked.ok, false);
    assert.equal(calledOnBad, false, 'Must never push invalid Luau to Studio');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
