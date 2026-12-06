# A GitHub checkout without a token does not open a session

Spec #1 (story 54) let a session open without a GitHub token, with a one-line notice in the setup log, so that missing credentials never blocked local work. In the first manual run the agent never saw that notice: it tried `gh`, fell back to fetching the issue through a host tool, did the work and only then found it could not push or open the PR. Working in a Sandbox means delivering through push and PR, so a session that cannot do either fails late, after the work is done. We reverse the decision: when `origin` is on GitHub and `<config dir>/github/<owner>/<repo>` holds no token, the session does not open and the error points to `pi-sbx github-setup`, the same fail-fast as a missing `DAYTONA_API_KEY`.

## Consequences

- An origin not on GitHub (or no origin) still opens without credential: there is no token to ask for.
- Resuming a session is checked the same way, so deleting the token file closes the repository to pi-sbx.
- Only presence is checked at open; an expired or revoked token still fails at push time.
