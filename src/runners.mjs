import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { redactSecrets, safeSpawn } from './security.mjs';

export const DEFAULT_RUNNERS_ROOT = 'D:\\GitHub-Runners';
export const DEFAULT_REGISTRY_PATH = join(DEFAULT_RUNNERS_ROOT, 'config', 'runners.json');
export const DEFAULT_LOG_DIR = join(DEFAULT_RUNNERS_ROOT, 'logs');

const WINDOWS_LABELS = ['self-hosted', 'Windows', 'X64', 'local-ci'];
const LINUX_LABELS = ['self-hosted', 'Linux', 'X64', 'local-ci'];

function defaultExec(cmd, args = [], opts = {}) {
  return safeSpawn(cmd, args, opts);
}

function ghJson(args, execFn = defaultExec) {
  const res = execFn('gh', args, { timeout: 60000 });
  if (!res.ok) {
    throw new Error(res.stderr || res.error || `gh ${args.join(' ')} failed`);
  }
  return res.stdout ? JSON.parse(res.stdout) : null;
}

/** Load the centralized runner registry JSON, returning a valid default structure if absent. */
export function loadRunnerRegistry(registryPath = DEFAULT_REGISTRY_PATH) {
  if (!existsSync(registryPath)) {
    return {
      version: 1,
      owner: null,
      host: process.env.COMPUTERNAME || 'local-host',
      runnerVersion: '2.338.2',
      updatedAt: null,
      runners: []
    };
  }
  return JSON.parse(readFileSync(registryPath, 'utf8').replace(/^\uFEFF/, ''));
}

/** Persist the centralized runner registry JSON safely. */
export function saveRunnerRegistry(registryPath = DEFAULT_REGISTRY_PATH, data) {
  mkdirSync(dirname(registryPath), { recursive: true });
  const payload = {
    version: data.version || 1,
    owner: data.owner || null,
    host: data.host || process.env.COMPUTERNAME || 'local-host',
    runnerVersion: data.runnerVersion || '2.338.2',
    updatedAt: new Date().toISOString(),
    runners: Array.isArray(data.runners) ? data.runners : []
  };
  writeFileSync(registryPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  return payload;
}

/** Analyze a GitHub Actions workflow YAML text for runner compatibility, OS, tools, and security risks. */
export function validateWorkflowContent(yamlText, { filename = 'workflow.yml', isPublic = false } = {}) {
  const text = String(yamlText || '');
  const lines = text.split(/\r?\n/);

  const runsOnMatches = [];
  for (const line of lines) {
    const m = line.match(/^\s*runs-on:\s*(.+?)\s*(?:#.*)?$/);
    if (m) runsOnMatches.push(m[1].trim());
  }

  const usesDocker = /(^|\s)(services:\s*$|container:\s*|docker\s+(build|run|compose|exec|pull)|uses:\s*trufflesecurity\/trufflehog)/m.test(text);
  const usesMatrix = /^\s*matrix:\s*$/m.test(text);
  const usesBash = /(shell:\s*bash|\|\s*\n|\$\(|apt-get|curl\s+-|chmod\s+|unzip\s+)/m.test(text);
  const usesPowershell = /shell:\s*(pwsh|powershell)\b/i.test(text);
  const usesMacos = runsOnMatches.some(r => /macos/i.test(r));
  const usesWindowsHosted = runsOnMatches.some(r => /windows-(latest|2019|2022|2025)/i.test(r));
  const usesUbuntuHosted = runsOnMatches.some(r => /ubuntu-(latest|20\.04|22\.04|24\.04)/i.test(r));
  const hasPullRequestTrigger = /^\s*pull_request(_target)?:/m.test(text);

  const tools = [];
  if (/setup-node|npm\s+|pnpm|yarn|npx/i.test(text)) tools.push('node');
  if (/setup-python|python3?\s+|pip\s+/i.test(text)) tools.push('python');
  if (/setup-java|gradlew|android/i.test(text)) tools.push('java-android');
  if (/setup-dotnet|dotnet\s+|inno|iscc/i.test(text)) tools.push('dotnet');
  if (/playwright/i.test(text)) tools.push('playwright');
  if (/electron/i.test(text)) tools.push('electron');
  if (usesDocker) tools.push('docker');

  const secretsReferenced = [];
  for (const m of text.matchAll(/\$\{\{\s*secrets\.([A-Z0-9_]+)\s*\}\}/g)) {
    if (!secretsReferenced.includes(m[1])) secretsReferenced.push(m[1]);
  }

  const warnings = [];
  let recommendedOs = 'windows';
  let compatible = true;

  if (usesMacos && !usesWindowsHosted && !usesUbuntuHosted) {
    recommendedOs = 'unsupported';
    compatible = false;
    warnings.push('Workflow requires macOS runner, which is unsupported on Windows/WSL2 host.');
  } else if (isPublic) {
    recommendedOs = 'github-hosted-public';
    compatible = false;
    warnings.push('Public repository: keep on GitHub-hosted runners (0 billed minutes) to protect local PC from untrusted fork PRs.');
  } else if (usesDocker || /apt-get\s+install/i.test(text)) {
    recommendedOs = 'linux';
  } else if (usesWindowsHosted || usesPowershell) {
    recommendedOs = 'windows';
  } else {
    recommendedOs = 'windows';
  }

  if (isPublic && hasPullRequestTrigger) {
    warnings.push('Public pull_request trigger must never execute on persistent local self-hosted runners.');
  }
  if (usesMatrix) {
    warnings.push('Matrix job detected: inspect matrix OS dimensions before migrating.');
  }

  return {
    filename,
    compatible,
    recommendedOs,
    runsOn: runsOnMatches,
    usesDocker,
    usesMatrix,
    usesBash,
    usesPowershell,
    usesMacos,
    hasPullRequestTrigger,
    tools,
    secretsReferenced,
    warnings
  };
}

/** Migrate compatible GitHub-hosted runs-on targets to self-hosted Windows or Linux labels. */
export function migrateWorkflowContent(yamlText, { targetOs = 'windows', filename = 'workflow.yml', isPublic = false, forcePublic = false } = {}) {
  const analysis = validateWorkflowContent(yamlText, { filename, isPublic });
  if (isPublic && !forcePublic) {
    throw new Error(`Refusing to migrate public repository workflow ${filename} to local self-hosted runner without forcePublic=true`);
  }
  if (analysis.usesMacos) {
    throw new Error(`Workflow ${filename} requires macOS and cannot run on local Windows/WSL2 runners`);
  }
  if (targetOs === 'windows' && analysis.usesDocker) {
    throw new Error(`Workflow ${filename} requires Docker/Linux service containers; migrate to targetOs='linux' instead`);
  }

  const targetLabel = targetOs === 'linux'
    ? `[${LINUX_LABELS.join(', ')}]`
    : `[${WINDOWS_LABELS.join(', ')}]`;

  let changed = false;
  const lines = String(yamlText || '').split(/\r?\n/);
  const out = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = line.match(/^(\s*)runs-on:\s*(ubuntu-(?:latest|20\.04|22\.04|24\.04)|windows-(?:latest|2019|2022|2025))\s*(#.*)?$/i);
    if (m) {
      out.push(`${m[1]}runs-on: ${targetLabel}${m[3] ? ' ' + m[3] : ''}`);
      changed = true;
      if (targetOs === 'windows' && analysis.usesBash && !analysis.usesPowershell) {
        const nextLines = lines.slice(i + 1, i + 6).join('\n');
        if (!/defaults:\s*\n\s*run:\s*\n\s*shell:\s*bash/.test(nextLines)) {
          out.push(`${m[1]}defaults:`);
          out.push(`${m[1]}  run:`);
          out.push(`${m[1]}    shell: bash`);
        }
      }
      continue;
    }
    out.push(line);
  }

  return {
    changed,
    targetOs,
    targetLabel,
    analysis,
    content: out.join('\n')
  };
}

/** Discover all owned GitHub repositories with pagination, workflows, runners, and secret names (never values). */
export function discoverRepos({ owner = null, execFn = defaultExec } = {}) {
  const endpoint = 'user/repos?affiliation=owner&per_page=100';
  const repos = ghJson(['api', '--paginate', endpoint], execFn) || [];
  const filtered = owner ? repos.filter(r => r.owner?.login?.toLowerCase() === owner.toLowerCase()) : repos;

  const inventory = [];
  for (const r of filtered) {
    let workflows = [];
    try {
      const wfResp = ghJson(['api', `repos/${r.full_name}/contents/.github/workflows`], execFn);
      const list = Array.isArray(wfResp) ? wfResp : (wfResp ? [wfResp] : []);
      workflows = list.filter(x => /\.ya?ml$/i.test(x.name)).map(x => x.name);
    } catch {
      workflows = [];
    }

    let runners = [];
    try {
      const runResp = ghJson(['api', `repos/${r.full_name}/actions/runners`], execFn);
      runners = (runResp?.runners || []).map(rn => ({
        name: rn.name,
        status: rn.status,
        os: rn.os,
        busy: rn.busy,
        labels: (rn.labels || []).map(l => l.name)
      }));
    } catch {
      runners = [];
    }

    let secretNames = [];
    try {
      const secResp = ghJson(['api', `repos/${r.full_name}/actions/secrets`], execFn);
      secretNames = (secResp?.secrets || []).map(s => s.name);
    } catch {
      secretNames = [];
    }

    inventory.push({
      name: r.name,
      full_name: r.full_name,
      private: Boolean(r.private),
      archived: Boolean(r.archived),
      fork: Boolean(r.fork),
      default_branch: r.default_branch,
      language: r.language || null,
      workflows,
      runners,
      secretNames
    });
  }

  return {
    total: inventory.length,
    withWorkflows: inventory.filter(r => r.workflows.length > 0).length,
    repositories: inventory
  };
}

function getLocalRunnerState(entry, execFn = defaultExec) {
  if (entry.mode === 'windows-service') {
    const res = execFn('powershell.exe', [
      '-NoProfile', '-Command',
      `$s = Get-Service -Name '${entry.serviceName}' -ErrorAction SilentlyContinue; if ($s) { "$($s.Status)|$($s.StartType)" } else { 'Missing' }`
    ]);
    return (res.stdout || '').trim() || 'Unknown';
  }
  if (entry.mode === 'windows-task') {
    const res = execFn('powershell.exe', [
      '-NoProfile', '-Command',
      `$t = Get-ScheduledTask -TaskName '${entry.taskName}' -ErrorAction SilentlyContinue; if ($t) { "$($t.State)" } else { 'Missing' }`
    ]);
    return (res.stdout || '').trim() || 'Unknown';
  }
  if (entry.mode === 'wsl-systemd') {
    const distro = entry.wslDistro || 'Ubuntu';
    const res = execFn('wsl.exe', ['-d', distro, '--', 'systemctl', 'is-active', entry.serviceName]);
    return (res.stdout || '').trim() || (res.ok ? 'active' : 'inactive');
  }
  return 'Unknown';
}

/** Check local service/task status and live GitHub online status for registered runners. */
export function getRunnerStatus({ registryPath = DEFAULT_REGISTRY_PATH, repo = null, checkGitHub = true, execFn = defaultExec } = {}) {
  const reg = loadRunnerRegistry(registryPath);
  const selected = repo ? reg.runners.filter(r => r.repo === repo || r.name === repo) : reg.runners;

  const results = selected.map(entry => {
    const localState = getLocalRunnerState(entry, execFn);
    let githubStatus = 'unchecked';
    let githubLabels = entry.labels || [];
    if (checkGitHub && entry.owner && entry.repo) {
      try {
        const api = ghJson(['api', `repos/${entry.owner}/${entry.repo}/actions/runners`], execFn);
        const match = (api?.runners || []).find(rn => rn.name === entry.name);
        if (match) {
          githubStatus = match.busy ? `${match.status} (busy)` : match.status;
          githubLabels = (match.labels || []).map(l => l.name);
        } else {
          githubStatus = 'not-registered';
        }
      } catch (err) {
        githubStatus = `error: ${redactSecrets(err.message)}`;
      }
    }
    return {
      name: entry.name,
      repo: entry.repo,
      os: entry.os,
      mode: entry.mode,
      preserved: Boolean(entry.preserved),
      localState,
      githubStatus,
      labels: githubLabels,
      installDir: entry.installDir
    };
  });

  return {
    registryPath,
    count: results.length,
    online: results.filter(r => r.githubStatus.startsWith('online')).length,
    runners: results
  };
}

function controlRunner(entry, action, execFn = defaultExec) {
  if (!['start', 'stop', 'restart'].includes(action)) {
    throw new Error(`Unsupported runner action: ${action}`);
  }
  if (entry.mode === 'windows-service') {
    const verb = action === 'start' ? 'Start-Service' : action === 'stop' ? 'Stop-Service' : 'Restart-Service';
    const flag = action === 'start' ? '' : ' -Force';
    return execFn('powershell.exe', ['-NoProfile', '-Command', `${verb} -Name '${entry.serviceName}'${flag}`]);
  }
  if (entry.mode === 'windows-task') {
    if (action === 'start') {
      return execFn('powershell.exe', ['-NoProfile', '-Command', `Start-ScheduledTask -TaskName '${entry.taskName}'`]);
    }
    if (action === 'stop') {
      return execFn('powershell.exe', ['-NoProfile', '-Command', `Stop-ScheduledTask -TaskName '${entry.taskName}'`]);
    }
    return execFn('powershell.exe', ['-NoProfile', '-Command', `Stop-ScheduledTask -TaskName '${entry.taskName}' -ErrorAction SilentlyContinue; Start-Sleep -Seconds 2; Start-ScheduledTask -TaskName '${entry.taskName}'`]);
  }
  if (entry.mode === 'wsl-systemd') {
    return execFn('wsl.exe', ['-u', 'root', '-d', entry.wslDistro || 'Ubuntu', '--', 'systemctl', action, entry.serviceName]);
  }
  throw new Error(`Unsupported runner mode: ${entry.mode}`);
}

export function manageRunnersAction(action, { registryPath = DEFAULT_REGISTRY_PATH, repo = null, execFn = defaultExec } = {}) {
  const reg = loadRunnerRegistry(registryPath);
  const selected = repo ? reg.runners.filter(r => r.repo === repo || r.name === repo) : reg.runners;
  if (selected.length === 0) throw new Error(`No matching runner found for filter: ${repo || 'all'}`);

  const outcomes = selected.map(entry => {
    const res = controlRunner(entry, action, execFn);
    return {
      name: entry.name,
      repo: entry.repo,
      action,
      ok: res.ok,
      detail: res.ok ? 'ok' : redactSecrets(res.stderr || res.error || 'failed')
    };
  });
  return { action, ok: outcomes.every(o => o.ok), outcomes };
}

/** Register and install a new Windows or WSL2 Linux self-hosted runner for an owned private repository. */
export function registerAndInstallRunner({
  owner = 'Zohaib-Jadoon',
  repo,
  os = 'windows',
  runnerName = null,
  labels = ['local-ci'],
  rootDir = DEFAULT_RUNNERS_ROOT,
  registryPath = DEFAULT_REGISTRY_PATH,
  mode = 'service',
  execFn = defaultExec
} = {}) {
  if (!repo) throw new Error('Repository name is required (--repo <name>)');
  const reg = loadRunnerRegistry(registryPath);
  const repoMeta = ghJson(['api', `repos/${owner}/${repo}`], execFn);
  if (repoMeta.archived) throw new Error(`Refusing to register runner on archived repository ${owner}/${repo}`);
  if (repoMeta.private === false) throw new Error(`Refusing to attach persistent self-hosted runner to public repository ${owner}/${repo}`);

  const targetOs = os.toLowerCase() === 'linux' ? 'Linux' : 'Windows';
  const name = runnerName || `local-ci-${targetOs === 'Linux' ? 'linux' : 'win'}-${repo}`;
  const tokResp = ghJson(['api', '-X', 'POST', `repos/${owner}/${repo}/actions/runners/registration-token`], execFn);
  const token = tokResp?.token;
  if (!token) throw new Error(`Could not obtain short-lived registration token for ${owner}/${repo}`);

  if (targetOs === 'Windows') {
    const pkgZip = join(rootDir, 'packages', `actions-runner-win-x64-${reg.runnerVersion || '2.338.2'}.zip`);
    if (!existsSync(pkgZip)) throw new Error(`Missing verified runner package at ${pkgZip}`);
    const installDir = join(rootDir, 'windows', repo);
    const tmpDir = join(rootDir, 'tmp', repo);
    const npmCache = join(tmpDir, 'npm-cache');
    mkdirSync(installDir, { recursive: true });
    mkdirSync(npmCache, { recursive: true });

    if (!existsSync(join(installDir, 'config.cmd'))) {
      const ext = execFn('powershell.exe', ['-NoProfile', '-Command', `Expand-Archive -Path '${pkgZip}' -DestinationPath '${installDir}' -Force`], { timeout: 120000 });
      if (!ext.ok) throw new Error(`Failed to extract runner zip: ${ext.stderr}`);
    }

    const envText = [
      `TEMP=${tmpDir}`,
      `TMP=${tmpDir}`,
      `npm_config_cache=${npmCache}`,
      'DOTNET_CLI_TELEMETRY_OPTOUT=1',
      'NEXT_TELEMETRY_DISABLED=1',
      `ACTIONS_RUNNER_HOOK_JOB_STARTED=${join(rootDir, 'management', 'job-gate-start.js')}`,
      `ACTIONS_RUNNER_HOOK_JOB_COMPLETED=${join(rootDir, 'management', 'job-gate-complete.js')}`
    ].join('\r\n') + '\r\n';
    writeFileSync(join(installDir, '.env'), envText, 'ascii');

    const cfgArgs = [
      '--unattended',
      '--url', `https://github.com/${owner}/${repo}`,
      '--token', token,
      '--name', name,
      '--labels', labels.join(','),
      '--work', '_work',
      '--replace'
    ];
    if (mode === 'service') cfgArgs.push('--runasservice');

    const cfg = execFn(join(installDir, 'config.cmd'), cfgArgs, { cwd: installDir, timeout: 120000 });
    if (!cfg.ok) throw new Error(`Runner config.cmd failed: ${redactSecrets(cfg.stderr || cfg.stdout)}`);

    let serviceName = null;
    let taskName = null;
    let actualMode = 'windows-service';
    if (mode === 'service') {
      serviceName = readFileSync(join(installDir, '.service'), 'utf8').trim();
    } else {
      actualMode = 'windows-task';
      taskName = `GitHubRunner-Win-${repo}`;
      const psCmd = `$a=New-ScheduledTaskAction -Execute 'powershell.exe' -Argument '-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "${join(rootDir, 'management', 'start-preserved-runner.ps1')}" -RunnerDir "${installDir}" -Name "${repo}"'; $t=New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME; $p=New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited; $s=New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Seconds 0) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew; Register-ScheduledTask -TaskName '${taskName}' -Action $a -Trigger $t -Principal $p -Settings $s -Force | Out-Null; Start-ScheduledTask -TaskName '${taskName}'`;
      const tk = execFn('powershell.exe', ['-NoProfile', '-Command', psCmd]);
      if (!tk.ok) throw new Error(`Failed to register task ${taskName}: ${tk.stderr}`);
    }

    const entry = {
      name,
      repo,
      owner,
      os: 'Windows',
      labels: ['self-hosted', 'Windows', 'X64', ...labels],
      installDir,
      mode: actualMode,
      serviceName,
      taskName,
      preserved: false,
      registeredAt: new Date().toISOString()
    };
    reg.runners = reg.runners.filter(r => r.name !== name);
    reg.runners.push(entry);
    saveRunnerRegistry(registryPath, reg);
    return entry;
  }

  // Linux (WSL2 Ubuntu)
  const wslDir = `/opt/github-runners/${repo}`;
  const pkgWsl = `/mnt/d/GitHub-Runners/packages/actions-runner-linux-x64-${reg.runnerVersion || '2.338.2'}.tar.gz`;
  const setupCmd = [
    'set -e',
    `mkdir -p '${wslDir}'`,
    `if [ ! -f '${wslDir}/config.sh' ]; then tar xzf '${pkgWsl}' -C '${wslDir}'; fi`,
    `cd '${wslDir}'`,
    `./config.sh --unattended --url 'https://github.com/${owner}/${repo}' --token '${token}' --name '${name}' --labels '${labels.join(',')}' --work '_work' --replace`
  ].join(' && ');
  const cfg = execFn('wsl.exe', ['-u', 'cp', '-d', 'Ubuntu', '--', 'bash', '-c', setupCmd], { timeout: 120000 });
  if (!cfg.ok) throw new Error(`WSL runner config failed: ${redactSecrets(cfg.stderr || cfg.stdout)}`);

  const svcRes = execFn('wsl.exe', ['-u', 'root', '-d', 'Ubuntu', '--', 'bash', '-c', `cd '${wslDir}' && (./svc.sh uninstall 2>/dev/null || true) && ./svc.sh install cp && ./svc.sh start && cat '${wslDir}/.service'`], { timeout: 120000 });
  if (!svcRes.ok) throw new Error(`WSL svc.sh install failed: ${redactSecrets(svcRes.stderr || svcRes.stdout)}`);
  const svcName = (svcRes.stdout || '').trim().split(/\r?\n/).pop().trim();

  const entry = {
    name,
    repo,
    owner,
    os: 'Linux',
    labels: ['self-hosted', 'Linux', 'X64', ...labels],
    installDir: wslDir,
    wslDistro: 'Ubuntu',
    mode: 'wsl-systemd',
    serviceName: svcName,
    taskName: 'GitHubRunners-WSL-KeepAlive',
    preserved: false,
    registeredAt: new Date().toISOString()
  };
  reg.runners = reg.runners.filter(r => r.name !== name);
  reg.runners.push(entry);
  saveRunnerRegistry(registryPath, reg);
  return entry;
}

/** Update the cached official runner package metadata from actions/runner latest release (or report current version). */
export function checkOrUpdateRunnerPackage({ rootDir = DEFAULT_RUNNERS_ROOT, registryPath = DEFAULT_REGISTRY_PATH, execFn = defaultExec } = {}) {
  const reg = loadRunnerRegistry(registryPath);
  const rel = ghJson(['api', 'repos/actions/runner/releases/latest'], execFn);
  const latestTag = rel?.tag_name || '';
  const latestVer = latestTag.replace(/^v/, '');
  return {
    currentVersion: reg.runnerVersion || 'unknown',
    latestVersion: latestVer,
    upToDate: latestVer === (reg.runnerVersion || ''),
    packagesDir: join(rootDir, 'packages')
  };
}

/** Inspect recent runner logs and job-gate logs without exposing secrets. */
export function inspectRunnerLogs({ registryPath = DEFAULT_REGISTRY_PATH, repo = null, lines = 25, execFn = defaultExec } = {}) {
  const reg = loadRunnerRegistry(registryPath);
  const selected = repo ? reg.runners.filter(r => r.repo === repo || r.name === repo) : reg.runners;
  const output = [];

  for (const entry of selected) {
    let tail = '';
    if (entry.mode === 'wsl-systemd') {
      const res = execFn('wsl.exe', ['-d', entry.wslDistro || 'Ubuntu', '--', 'journalctl', '-u', entry.serviceName, '-n', String(lines), '--no-pager']);
      tail = res.stdout || res.stderr || '';
    } else {
      const diagDir = join(entry.installDir, '_diag');
      if (existsSync(diagDir)) {
        const files = readdirSync(diagDir)
          .filter(f => f.startsWith('Runner_') && f.endsWith('.log'))
          .map(f => ({ f, m: statSync(join(diagDir, f)).mtimeMs }))
          .sort((a, b) => b.m - a.m);
        if (files.length > 0) {
          const raw = readFileSync(join(diagDir, files[0].f), 'utf8').split(/\r?\n/);
          tail = raw.slice(-lines).join('\n');
        }
      }
    }
    output.push({ name: entry.name, repo: entry.repo, os: entry.os, tail: redactSecrets(tail) });
  }
  return output;
}

/** Diagnose recent failed GitHub Actions workflow runs for one repository or all registered repositories. */
export function diagnoseFailedJobs({ owner = 'Zohaib-Jadoon', repo = null, registryPath = DEFAULT_REGISTRY_PATH, limit = 5, execFn = defaultExec } = {}) {
  const repos = repo
    ? [repo]
    : [...new Set(loadRunnerRegistry(registryPath).runners.map(r => r.repo))];

  const findings = [];
  for (const r of repos) {
    try {
      const runs = ghJson(['api', `repos/${owner}/${r}/actions/runs?per_page=${limit}`], execFn);
      for (const run of runs?.workflow_runs || []) {
        if (run.conclusion === 'failure') {
          const jobs = ghJson(['api', `repos/${owner}/${r}/actions/runs/${run.id}/jobs`], execFn);
          const failedJobs = (jobs?.jobs || [])
            .filter(j => j.conclusion === 'failure')
            .map(j => ({ name: j.name, runner: j.runner_name || 'unassigned', html_url: j.html_url }));
          findings.push({
            repo: r,
            runId: run.id,
            workflow: run.name,
            branch: run.head_branch,
            createdAt: run.created_at,
            failedJobs
          });
        }
      }
    } catch (err) {
      findings.push({ repo: r, error: redactSecrets(err.message) });
    }
  }
  return { checkedRepos: repos.length, failedRuns: findings };
}

/** Remove an explicitly selected non-preserved runner (requires confirm=true). */
export function removeRunner({ name, registryPath = DEFAULT_REGISTRY_PATH, confirm = false, allowPreserved = false, execFn = defaultExec } = {}) {
  if (!name) throw new Error('Runner name is required (--name <runner-name>)');
  if (!confirm) throw new Error('Refusing to remove runner without --confirm');

  const reg = loadRunnerRegistry(registryPath);
  const entry = reg.runners.find(r => r.name === name);
  if (!entry) throw new Error(`Runner not found in registry: ${name}`);
  if (entry.preserved && !allowPreserved) {
    throw new Error(`Refusing to remove preserved runner ${name} without explicit --allow-preserved`);
  }

  controlRunner(entry, 'stop', execFn);

  const tokResp = ghJson(['api', '-X', 'POST', `repos/${entry.owner}/${entry.repo}/actions/runners/remove-token`], execFn);
  const token = tokResp?.token;
  if (!token) throw new Error(`Could not obtain removal token for ${entry.owner}/${entry.repo}`);

  if (entry.mode === 'wsl-systemd') {
    execFn('wsl.exe', ['-u', 'root', '-d', entry.wslDistro || 'Ubuntu', '--', 'bash', '-c', `cd '${entry.installDir}' && ./svc.sh uninstall || true`]);
    execFn('wsl.exe', ['-u', 'cp', '-d', 'Ubuntu', '--', 'bash', '-c', `cd '${entry.installDir}' && ./config.sh remove --token '${token}'`]);
  } else {
    if (entry.mode === 'windows-service') {
      execFn(join(entry.installDir, 'config.cmd'), ['remove', '--token', token], { cwd: entry.installDir });
    } else {
      execFn('powershell.exe', ['-NoProfile', '-Command', `Unregister-ScheduledTask -TaskName '${entry.taskName}' -Confirm:$false -ErrorAction SilentlyContinue`]);
      execFn(join(entry.installDir, 'config.cmd'), ['remove', '--token', token], { cwd: entry.installDir });
    }
    if (!entry.preserved && entry.installDir.startsWith(DEFAULT_RUNNERS_ROOT)) {
      rmSync(entry.installDir, { recursive: true, force: true });
    }
  }

  reg.runners = reg.runners.filter(r => r.name !== name);
  saveRunnerRegistry(registryPath, reg);
  return { removed: name, repo: entry.repo, os: entry.os };
}

/** Safely clean stale runner diagnostic logs and temp caches (never touches source repos or credentials). */
export function cleanupRunners({ rootDir = DEFAULT_RUNNERS_ROOT, maxAgeDays = 14, dryRun = false, execFn = defaultExec } = {}) {
  const script = join(rootDir, 'management', 'cleanup-runners.ps1');
  if (!existsSync(script)) throw new Error(`Missing cleanup script at ${script}`);
  const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-MaxAgeDays', String(maxAgeDays)];
  if (dryRun) args.push('-DryRun');
  const res = execFn('powershell.exe', args);
  if (!res.ok) throw new Error(res.stderr || 'Cleanup failed');
  return { ok: true, output: res.stdout.trim() };
}

/** Guided one-command onboarding for a new private repository: validate workflows, register runner, optionally migrate workflows. */
export function onboardRepo({
  owner = 'Zohaib-Jadoon',
  repo,
  os = 'windows',
  projectPath = null,
  migrate = false,
  registryPath = DEFAULT_REGISTRY_PATH,
  execFn = defaultExec
} = {}) {
  if (!repo) throw new Error('Repository name is required (--repo <name>)');
  const entry = registerAndInstallRunner({ owner, repo, os, registryPath, execFn });
  const migratedFiles = [];

  if (migrate && projectPath) {
    const wfDir = join(resolve(projectPath), '.github', 'workflows');
    if (existsSync(wfDir)) {
      for (const file of readdirSync(wfDir).filter(f => /\.ya?ml$/i.test(f))) {
        const full = join(wfDir, file);
        const raw = readFileSync(full, 'utf8');
        const res = migrateWorkflowContent(raw, { targetOs: os.toLowerCase(), filename: file, isPublic: false });
        if (res.changed) {
          writeFileSync(full, res.content, 'utf8');
          migratedFiles.push(file);
        }
      }
    }
  }
  return { registered: entry, migratedFiles };
}

/** Validate or migrate a workflow file on disk. */
export function processWorkflowFile(filePath, { mode = 'validate', targetOs = 'windows', isPublic = false, forcePublic = false, write = false } = {}) {
  const abs = resolve(filePath);
  const raw = readFileSync(abs, 'utf8');
  if (mode === 'validate') {
    return validateWorkflowContent(raw, { filename: abs, isPublic });
  }
  const migrated = migrateWorkflowContent(raw, { targetOs, filename: abs, isPublic, forcePublic });
  if (write && migrated.changed) {
    writeFileSync(abs, migrated.content, 'utf8');
  }
  return { file: abs, wrote: write && migrated.changed, ...migrated };
}
