/**
 * Unit tests start the frame check as a child process. In a pull request CI
 * sets GITHUB_BASE_REF and GITHUB_HEAD_REF, and the child inherits them: the
 * check then judges a small test folder as a release into `main` (block 10b)
 * or compares it with a base branch (block 24). A test is about its own
 * folder, never about the pull request it happens to run in, so both
 * variables are removed for the whole test run. A test that needs one passes
 * it in its own `env`.
 */
delete process.env.GITHUB_BASE_REF;
delete process.env.GITHUB_HEAD_REF;
