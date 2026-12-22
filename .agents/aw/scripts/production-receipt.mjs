import { execFileSync } from 'node:child_process';

const [repo, sha] = process.argv.slice(2);
const gh = (...args) => execFileSync('gh', [...args, '--repo', repo], {
  encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 60_000, maxBuffer: 16 * 1024 * 1024,
});

function receipt() {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? '') || !/^[a-f0-9]{40}$/.test(sha ?? '')) {
    return ['fail', 'Unconfirmed: expected a GitHub repository and full merge SHA'];
  }
  const [run] = JSON.parse(gh('run', 'list', '--workflow', 'deploy.yml', '--branch', 'main',
    '--event', 'push', '--commit', sha, '--limit', '1', '--json', 'databaseId,headSha,status,conclusion'));
  if (!run || run.headSha !== sha) return ['fail', 'Unconfirmed: no push Deploy run for the merge SHA'];

  const runUrl = `https://github.com/${repo}/actions/runs/${run.databaseId}`;
  if (run.status !== 'completed' || run.conclusion !== 'success') {
    return ['fail', `Unconfirmed: Deploy did not complete successfully (${runUrl})`];
  }

  const readAttempt = (...args) => JSON.parse(gh('run', 'view', String(run.databaseId), ...args,
    '--json', 'attempt,conclusion,jobs'));
  let attempt = readAttempt();
  const productionJobs = ['Deploy → production', 'Promote web → production (Vercel)',
    'Smoke test → production', 'Rollback → production functions', 'Rollback → production web (Vercel)'];
  const skipped = ({ jobs }) => productionJobs.every((name) =>
    jobs.some((job) => job.name === name && job.conclusion === 'skipped'));
  // A rerun can skip production because the first attempt already advanced the deployed SHA.
  while (attempt.conclusion === 'success' && skipped(attempt)) {
    if (attempt.attempt === 1) return ['skip', 'no production deployment'];
    const previous = attempt.attempt - 1;
    attempt = readAttempt('--attempt', String(previous));
    if (attempt.attempt !== previous) return ['fail', `Unconfirmed: could not read Deploy attempt ${previous} (${runUrl})`];
  }
  const url = `${runUrl}/attempts/${attempt.attempt}`;
  if (attempt.conclusion !== 'success') {
    return ['fail', `Unconfirmed: an earlier Deploy attempt did not complete successfully (${url})`];
  }
  const { jobs } = attempt;
  const job = (name) => jobs.find((entry) => entry.name === name);
  const stepPassed = (entry, name) => entry?.steps.some((step) => step.name === name && step.conclusion === 'success');
  const [api, web, smoke, ...rollbacks] = productionJobs.map(job);
  const apiDeployed = api?.conclusion === 'success' && stepPassed(api, 'Deploy edge functions (mcp + health)');
  const webDeployed = web?.conclusion === 'success' && stepPassed(web, 'Promote staged build to production');
  const smokePassed = (apiDeployed || webDeployed) && smoke?.conclusion === 'success';

  let migrations = api?.conclusion === 'skipped' ? 'skipped' : 'unconfirmed';
  if (stepPassed(api, 'Push database migrations')) {
    try {
      const log = gh('run', 'view', String(run.databaseId), '--attempt', String(attempt.attempt), '--job', String(api.databaseId), '--log');
      // gh sometimes labels the entire job UNKNOWN STEP. Match only the CLI's
      // exact output there, and only after Actions confirms the migration step passed.
      const output = log.split('\n').flatMap((line) => {
        const match = line.match(/^[^\t]+\t(?:Push database migrations|UNKNOWN STEP)\t\S+ (.*)$/);
        return match ? [match[1].trimEnd()] : [];
      });
      const ids = [...new Set(output.flatMap((line) => line.match(/^Applying migration (\d+)_[\w.-]+\.sql\.\.\.$/)?.[1] ?? []))];
      if (ids.length && output.includes('Finished supabase db push.')) migrations = `applied ${ids.join(', ')}`;
      else if (!ids.length && output.includes('Remote database is up to date.')) migrations = 'none pending';
    } catch {
      // Keep the rest of the receipt when the log is unavailable.
    }
  }

  const describe = (entry, deployed) => deployed ? 'deployed' : entry?.conclusion === 'skipped' ? 'skipped' : 'unconfirmed';
  const rollback = rollbacks.map((entry) => entry?.conclusion === 'skipped' ? 'skipped' : entry?.conclusion ?? 'unconfirmed').join('/');
  const details = `API ${describe(api, apiDeployed)}; migrations ${migrations}; web ${describe(web, webDeployed)}; `
    + `production smoke ${smokePassed ? 'passed' : smoke?.conclusion === 'skipped' ? 'skipped' : 'unconfirmed'}; rollback (API/web) ${rollback} (${url})`;
  const confirmed = (apiDeployed || api?.conclusion === 'skipped') && (webDeployed || web?.conclusion === 'skipped')
    && migrations !== 'unconfirmed' && smokePassed && rollback === 'skipped/skipped';
  return [confirmed ? 'pass' : 'fail', details];
}

let result;
try {
  result = receipt();
} catch {
  result = ['fail', 'Unconfirmed: could not read the GitHub Actions run or its jobs'];
}
console.log(`CHECK: ${result[0]} — ${result[1]}`);
process.exitCode = result[0] === 'fail' ? 1 : 0;
