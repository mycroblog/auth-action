# mycroblog/auth-action

Get an access token of a [mycroblog](https://github.com/mycroblog/my) server in a GitHub Actions job, without storing a
secret. The job shows the server an ID token that GitHub signs for it, and the server answers with an access token when
a trust policy of your app accepts the job.

## Usage

1. On the server, open **Settings → Apps** and register an app with the scopes the job needs. For a service, use an
   account of its own.
2. On the app's page, add a **trust policy** for GitHub Actions: the owner, the repository, and the branch or the
   environment whose jobs may get a token. Everyone who can run such a job can act as you with the scopes you give, so
   give few, and name a protected branch or environment.
3. Add the action to the job, with the app's client ID, which is not a secret:

```yaml
jobs:
  announce:
    runs-on: ubuntu-latest
    permissions:
      id-token: write
    steps:
      - id: auth
        uses: mycroblog/auth-action@v1
        with:
          server: https://my.example
          client-id: your-client-id
      - env:
          TOKEN: ${{ steps.auth.outputs.access-token }}
        run: |
          curl -sS --fail-with-body https://my.example/api/v1/statuses \
            -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
            -H "Idempotency-Key: $GITHUB_RUN_ID" -d '{"text":"Hello from a job","visibility":"public"}'
```

| Input | |
| --- | --- |
| `server` | The address of the server, such as `https://my.example`. |
| `client-id` | The client ID of the app. |

| Output | |
| --- | --- |
| `access-token` | The access token, masked in the log. |

The token works for an hour. The action revokes it when the job ends, so it is of no use to a later job: use the action
in each job that needs one.

## When it fails

| Message | What to check |
| --- | --- |
| This job cannot get an ID token | The job has `permissions: id-token: write`, and was not started by a pull request from a fork. |
| `invalid_grant` | The message lists what GitHub says of the job. Its `sub` must be one of the trust policy's. The app's page on the server shows which check failed. |
| `invalid_client` | `client-id` is that of an app registered on this server. |
| `unsupported_grant_type` | The server is too old to have trust policies. |

How the server decides is in its [documentation](https://mycroblog.dev/next/developers/authentication/#automations-without-a-stored-secret),
which also shows other platforms than GitHub Actions.

## Development

The action has no dependencies and no build step: `node --test` runs the tests. CI also runs the action against a
server built from mycroblog/my.
