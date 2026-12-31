#!/usr/bin/env bash
set -euo pipefail

# One-time setup: deploy to Cloud Run on every push to main (see cloudbuild.yaml).
# First deploy once with deploy-cloud-run.sh, and connect the GitHub repository to Cloud Build.
# Safe to run again.

PROJECT_ID="${GCP_PROJECT:?Set GCP_PROJECT}"
REGION=us-central1
SERVICE=missive-mcp
TRIGGER=missive-mcp-main
REPO_OWNER="${REPO_OWNER:-dangreenberg93}"
REPO_NAME="${REPO_NAME:-missive-mcp}"
DEPLOYER="missive-mcp-deployer@${PROJECT_ID}.iam.gserviceaccount.com"

RUNTIME_SA="$(gcloud run services describe "$SERVICE" --project="$PROJECT_ID" --region="$REGION" \
  --format='value(spec.template.spec.serviceAccountName)')"

if ! gcloud iam service-accounts describe "$DEPLOYER" --project="$PROJECT_ID" >/dev/null 2>&1; then
  gcloud iam service-accounts create missive-mcp-deployer --project="$PROJECT_ID" \
    --display-name="Deploys missive-mcp from GitHub"
  sleep 15 # A new account takes a moment to become usable.
fi

# Only what a deploy needs: this one service, its images, its runtime account, and build logs.
echo "Granting access..."
MEMBER="serviceAccount:${DEPLOYER}"
gcloud run services add-iam-policy-binding "$SERVICE" --project="$PROJECT_ID" --region="$REGION" \
  --member="$MEMBER" --role=roles/run.developer --quiet >/dev/null
gcloud artifacts repositories add-iam-policy-binding cloud-run-source-deploy --project="$PROJECT_ID" \
  --location="$REGION" --member="$MEMBER" --role=roles/artifactregistry.writer --quiet >/dev/null
gcloud iam service-accounts add-iam-policy-binding "$RUNTIME_SA" --project="$PROJECT_ID" \
  --member="$MEMBER" --role=roles/iam.serviceAccountUser --quiet >/dev/null
gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member="$MEMBER" --role=roles/logging.logWriter --condition=None --quiet >/dev/null

if gcloud builds triggers describe "$TRIGGER" --project="$PROJECT_ID" --region=global >/dev/null 2>&1; then
  echo "Trigger ${TRIGGER} already exists."
elif ! gcloud builds triggers create github --project="$PROJECT_ID" --region=global \
  --name="$TRIGGER" \
  --description="Deploy missive-mcp when main changes" \
  --repo-owner="$REPO_OWNER" --repo-name="$REPO_NAME" \
  --branch-pattern='^main$' \
  --build-config=cloudbuild.yaml \
  --service-account="projects/${PROJECT_ID}/serviceAccounts/${DEPLOYER}"; then
  echo
  echo "Could not create the trigger. If the repository is not connected yet, connect it here, then run this again:"
  echo "https://console.cloud.google.com/cloud-build/triggers;region=global/connect?project=${PROJECT_ID}"
  exit 1
fi

echo
echo "Automatic deploys are on: every push to main of ${REPO_OWNER}/${REPO_NAME} goes live after its tests pass."
