import { VERSION } from "../version.js";

/** Pull request text reaches the shell through variables only, so it cannot inject commands. */
export const workflow = () => `name: verdict

on: pull_request

permissions:
  contents: read
  security-events: write

jobs:
  verdict:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0
          persist-credentials: false
      - uses: actions/setup-node@v7
        with:
          node-version: 22
      - name: Check the change
        env:
          BASE_REF: \${{ github.base_ref }}
          PR_TITLE: \${{ github.event.pull_request.title }}
          PR_BODY: \${{ github.event.pull_request.body }}
          # Optional. With a key, the change is also compared with the pull request's description.
          ANTHROPIC_API_KEY: \${{ secrets.ANTHROPIC_API_KEY }}
        run: |
          set -- --base "origin/$BASE_REF" --format sarif --output "$RUNNER_TEMP/verdict.sarif"
          if [ -n "$ANTHROPIC_API_KEY" ]; then
            printf '%s\\n\\n%s\\n' "$PR_TITLE" "$PR_BODY" > "$RUNNER_TEMP/spec.md"
            set -- "$@" --spec-file "$RUNNER_TEMP/spec.md"
          fi
          npx --yes verdict-gate@${VERSION} "$@"
      # Pull requests from forks may not upload results. The check above still passes or fails.
      - name: Show findings on the pull request
        if: \${{ !cancelled() && github.event.pull_request.head.repo.full_name == github.repository }}
        uses: github/codeql-action/upload-sarif@v4
        with:
          sarif_file: \${{ runner.temp }}/verdict.sarif
          category: verdict
`;
