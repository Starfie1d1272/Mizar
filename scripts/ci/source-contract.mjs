const sourceJobConclusions = {
  'ci-gate': ['success'],
  quality: ['success'],
  build: ['success', 'skipped'],
  'native build / Windows': ['success', 'skipped'],
};

export function assertSourceJobs(jobs, run) {
  for (const [name, conclusions] of Object.entries(sourceJobConclusions)) {
    const matches = jobs.filter((job) => job.name === name);
    const [job] = matches;
    if (
      matches.length !== 1 ||
      job.status !== 'completed' ||
      !conclusions.includes(job.conclusion) ||
      job.run_id !== run.id ||
      job.head_sha !== run.head_sha
    ) {
      throw new Error(`CI 任务缺失或结果不符合要求：${name}`);
    }
  }
}
