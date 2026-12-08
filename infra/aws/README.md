# Production deployment: lakeFS and the Rift API on AWS

Target shape (spec sections 2, 3, 10): lakeFS 1.86.0 and the Rift API, both in Docker on ECS Fargate in `us-east-2`,
one dedicated S3 bucket, Neon Postgres, and an internet-facing ALB in front of the API. Clients only ever reach the API
at `https://api.rift.gripe`. lakeFS must not accept connections from the public internet; its public IP is for outbound access, and security groups enforce inbound isolation.

This runbook describes the ALB topology, not a completed tunnel migration. See [003: API ingress](../../specs/003-api-ingress.md) for the DRAFT comparison and gated cutover plan.

Replace the placeholders `ACCOUNT_ID`, `RIFT_BUCKET` and the secret names before use.
Nothing in this folder contains a credential.

## 1. S3 bucket

```sh
BUCKET=your-rift-bucket
aws s3api create-bucket --bucket "$BUCKET" --region us-east-2 --create-bucket-configuration LocationConstraint=us-east-2
aws s3api put-public-access-block --bucket "$BUCKET" --public-access-block-configuration \
  BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
aws s3api put-bucket-versioning --bucket "$BUCKET" --versioning-configuration Status=Suspended   # lakeFS versions objects itself
aws s3api put-bucket-encryption --bucket "$BUCKET" --server-side-encryption-configuration \
  '{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"AES256"}}]}'
sed "s/RIFT_BUCKET/$BUCKET/g" s3/bucket-policy.json > /tmp/bucket-policy.json
aws s3api put-bucket-policy --bucket "$BUCKET" --policy file:///tmp/bucket-policy.json
```

CORS (`s3/cors.json`) is only needed for a future browser UI. The CLI does not use it.

## 2. IAM

```sh
aws iam create-role --role-name rift-lakefs-task --assume-role-policy-document file://iam/ecs-tasks-trust-policy.json
sed "s/RIFT_BUCKET/$BUCKET/g" iam/lakefs-task-role-policy.json > /tmp/lakefs-task.json
aws iam put-role-policy --role-name rift-lakefs-task --policy-name rift-bucket-access --policy-document file:///tmp/lakefs-task.json
aws iam create-role --role-name rift-ecs-execution --assume-role-policy-document file://iam/ecs-tasks-trust-policy.json
aws iam attach-role-policy --role-name rift-ecs-execution \
  --policy-arn arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy
```

The execution role (`rift-ecs-execution`) also needs `secretsmanager:GetSecretValue` on every secret in section 4.
The task role is what lakeFS uses for S3. There are no S3 keys anywhere.

## 3. Neon

Create two databases in the same AWS region as the bucket:

- `lakefs`: lakeFS metadata. Use a direct (non-pooled) connection string with `sslmode=require`.
- `rift`: the Rift app tables. The API can use the pooled string.

Turn **off** scale-to-zero for the `lakefs` branch/endpoint, because cold starts make lakeFS calls time out (spec section 5).

## 4. Secrets

Each task definition reads its secrets by ARN from Secrets Manager. Create them all first:

```sh
aws secretsmanager create-secret --name rift/lakefs-db-url --secret-string 'postgres://USER:PASS@HOST/lakefs?sslmode=require'
aws secretsmanager create-secret --name rift/lakefs-encrypt-key --secret-string "$(openssl rand -hex 32)"
aws secretsmanager create-secret --name rift/rift-db-url --secret-string 'postgres://USER:PASS@HOST/rift?sslmode=require'
aws secretsmanager create-secret --name rift/google-oauth --secret-string '{"GOOGLE_CLIENT_ID":"...","GOOGLE_CLIENT_SECRET":"..."}'
aws secretsmanager create-secret --name rift/smtp-pass --secret-string 'RESEND_API_KEY'
aws secretsmanager create-secret --name rift/lakefs-admin --secret-string '{}'   # filled by the setup task in section 5
```

The Google OAuth client's redirect URI is `{RIFT_PUBLIC_URL}/v1/auth/browser/google/callback`.
The encrypt key must never change after first setup, or lakeFS cannot read its own secrets.

## 5. lakeFS on ECS

```sh
aws logs create-log-group --log-group-name /ecs/rift-lakefs
sed 's/ACCOUNT_ID/123456789012/g' ecs/lakefs-task-definition.json > /tmp/lakefs-task-def.json
aws ecs register-task-definition --cli-input-json file:///tmp/lakefs-task-def.json
```

Create the service `lakefs` in the same cluster with desired count 1, and register it in the Cloud Map private
namespace `rift.local` (service name `lakefs`). The API then reaches lakeFS at `http://lakefs.rift.local:8000`, which is
the `LAKEFS_ENDPOINT` in the API task definition. lakeFS has no load balancer and no public listener.

Network: this deployment uses public subnets with a public IP, and its security group admits port 8000 only from the
API's own security group. Verify that rule in the live service. Private subnets need an outbound route to Neon and required
AWS services; a NAT gateway is one option (about $33/month plus data), not the only possible egress design. Keep the
port-8000 rule limited to the API security group. A Cloudflare Tunnel would not replace this outbound connectivity.

One-time setup. Run the setup task once as a one-off Fargate task in the same subnets and security group:

```sh
aws logs create-log-group --log-group-name /ecs/rift-setup
aws ecs register-task-definition --cli-input-json file://ecs/lakefs-setup-task-definition.json
aws ecs run-task --cluster rift --launch-type FARGATE --task-definition rift-lakefs-setup \
  --network-configuration 'awsvpcConfiguration={subnets=[SUBNET_IDS],securityGroups=[LAKEFS_SG_ID],assignPublicIp=ENABLED}'
```

It calls `setup_lakefs` and writes the returned access key into the `rift/lakefs-admin` secret. The call works only once per
database. A second run exits with "setup returned no credentials (already set up?)". Check `/ecs/rift-setup` for the result.

## 6. Load balancer and DNS

- ALB `rift-api` (internet-facing) with an HTTPS listener on 443 using an ACM certificate for `api.rift.gripe`.
- Port 80 redirects to 443.
- Target group `rift-api`: port 3000, health check path `/v1/health`.
- The ALB security group allows 443 and 80 from the internet. The task security group allows port 3000 only from the ALB.
- DNS: `api.rift.gripe` is a CNAME to the ALB's DNS name, set to DNS only (not proxied) at Cloudflare.

## 7. Rift API on ECS

Build the image from the repository root. `RIFT_BUILD_COMMIT` is required; it is the build id that `/v1/health` reports:

```sh
docker build -f infra/aws/api/Dockerfile --build-arg RIFT_BUILD_COMMIT=<build-id> -t rift-api:vN .
aws ecr get-login-password --region us-east-2 | docker login --username AWS --password-stdin ACCOUNT_ID.dkr.ecr.us-east-2.amazonaws.com
docker tag rift-api:vN ACCOUNT_ID.dkr.ecr.us-east-2.amazonaws.com/rift-api:vN
docker push ACCOUNT_ID.dkr.ecr.us-east-2.amazonaws.com/rift-api:vN
```

Set the image tag in `ecs/api-task-definition.json`, then:

```sh
aws logs create-log-group --log-group-name /ecs/rift-api
aws ecs register-task-definition --cli-input-json file://ecs/api-task-definition.json
```

The task definition holds only non-secret settings in `environment`. Everything secret comes from Secrets Manager through
`secrets`. The repository requests 256 CPU units / 512 MiB. Confirm the cited 14-day CloudWatch sizing evidence and peak headroom before deployment; adding a sidecar shares that allocation. The task definition currently has no ECS container health check, so the ALB target check is not replaceable without the health/recovery work in spec 003.

Apply schema changes before the new service revision. Run the migration as a one-off Fargate task on the new revision, with
the command overridden to run the migration script:

```sh
aws ecs run-task --cluster rift --launch-type FARGATE --task-definition rift-api:N \
  --network-configuration 'awsvpcConfiguration={subnets=[SUBNET_IDS],securityGroups=[API_SG_ID],assignPublicIp=ENABLED}' \
  --overrides '{"containerOverrides":[{"name":"api","command":["/app/node_modules/.bin/tsx","scripts/migrate.ts"]}]}'
```

The migration is idempotent. Check that it exits 0 before you update the service. The first run also grants
`AUTH_ADMIN_EMAIL` administrator access.

Create the `rift-api` service (or update it) and wait for it to stabilise:

```sh
aws ecs update-service --cluster rift --service rift-api --task-definition rift-api:N
aws ecs wait services-stable --cluster rift --services rift-api
```

Verify: `GET https://api.rift.gripe/v1/health` shows build id N. `POST https://api.rift.gripe/v1/ws/x/copy` returns JSON 401,
not an HTML 404.

Environment variables set in `api-task-definition.json`:

| Name | Source |
|---|---|
| `LAKEFS_ENDPOINT` | `http://lakefs.rift.local:8000` (Cloud Map, section 5) |
| `RIFT_S3_BUCKET` | `RIFT_BUCKET` |
| `RIFT_PRESIGN_TTL_SECONDS` | `300` |
| `RIFT_PUBLIC_URL` | `https://api.rift.gripe` |
| `AUTH_ADMIN_EMAIL` | bootstrap only: the first administrator, granted once by the migration. A second admin is granted with `rift access` so one lost Google account is not a lockout. The last admin cannot be removed |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `MAIL_FROM` | Resend relay: `smtp.resend.com`, `465`, `resend`, a sender on a domain verified in Resend. Used for the 6-digit sign-in code |

Secrets (from Secrets Manager, section 4 and section 5):

| Name | Secret |
|---|---|
| `DATABASE_URL` | `rift/rift-db-url` |
| `LAKEFS_ACCESS_KEY_ID`, `LAKEFS_SECRET_ACCESS_KEY` | `rift/lakefs-admin` |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | `rift/google-oauth` |
| `SMTP_PASS` | `rift/smtp-pass` |

## 8. First workspace

The administrator from `AUTH_ADMIN_EMAIL` signs in and creates the first space. On your machine:

```sh
curl -fsSL https://api.rift.gripe/install.sh | sh
rift login --api https://api.rift.gripe   # opens the browser
rift space create acme-lab
```

The browser asks you to continue with Google. An address with no Google account can ask for a 6-digit code instead. After that, the CLI stores your account key.
Only addresses with a grant can sign in. An administrator grants them with `rift access grant EMAIL --role creator`, and
`rift access list` and `rift access revoke EMAIL` manage the list. The list lives in the database, not in configuration.

## 9. Checks before v0 ships

- Run `apps/api/scripts/acceptance.mjs` against the deployment (needs two existing workspaces and their admin keys).
- Spec test 11 (presigned round trip against the real bucket) needs a live AWS session. The local run used MinIO, so run `rift put` and `rift get` once against the real bucket.
