# Release Helpmonks Events for OpenClaw

Use the public Helpmonks/openclaw-plugin repository on `develop`. The source, manifest, tests, icon, license and README belong in GitHub. Keep credentials, customer data and local Gateway state outside the checkout.

## Prepare a version

1. Confirm that both Helpmonks API regions support all seven events and replay. Test a live event and a queued event across a Gateway restart in a test mailbox.
2. Set a new package version for each release. Check the minimum Gateway and plugin API versions. Set `openclaw.build.openclawVersion` to the exact OpenClaw version used to verify the package. Update the archive name and availability in the README.
3. Commit the reviewed source. Verify that the public commit matches your clean checkout. Run the commands below from that checkout. Use the same archive for both registries.

## Validate without publishing

Install the ClawHub CLI or replace `clawhub` with `pnpm dlx clawhub`. Run the tests with a current Node.js version supported by your Gateway. No compilation or dependency installation is required.

```sh
pnpm test
npm pack --ignore-scripts --pack-destination /tmp
tar -tzf /tmp/helpmonks-openclaw-events-0.1.0.tgz
npm publish /tmp/helpmonks-openclaw-events-0.1.0.tgz --access public --dry-run --ignore-scripts
clawhub package validate . --openclaw-version 2026.12.18 --out /tmp/helpmonks-plugin-report
clawhub package publish /tmp/helpmonks-openclaw-events-0.1.0.tgz --owner helpmonks --source-repo Helpmonks/openclaw-plugin --source-commit "$(git rev-parse HEAD)" --dry-run
```

Expect only `index.js`, `openclaw.plugin.json`, `package.json`, `assets/icon.png`, `README.md` and `LICENSE`. Install the archive in an isolated Gateway profile using the README instructions. Check that the plugin ID is `helpmonks-events`. Verify the configured agent can retrieve the test conversation through MCP.

## Release after approval

1. Confirm npm write access to `@helpmonks` with `npm whoami` and the organization's package permissions. Sign in to [ClawHub](https://clawhub.ai/) with GitHub. Confirm the publisher owns the `helpmonks` handle and that `clawhub whoami` identifies the authorized account.
2. After release approval, repeat each publish command without `--dry-run`. Keep the source commit and archive unchanged. Check each registry independently. A ClawHub receipt confirms submission. Wait for review and verification before announcing availability.
3. Check the published version and install each package in a separate clean Gateway profile. Use `openclaw plugins install npm:@helpmonks/openclaw-events` for npm and the installation command shown on the verified ClawHub listing for ClawHub. Confirm both use the same plugin ID. Update the README and Helpmonks guide with the verified installation commands.

See [ClawHub publishing](https://docs.openclaw.ai/clawhub/publishing) and [npm publish](https://docs.npmjs.com/cli/commands/npm-publish).
