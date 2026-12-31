#!/usr/bin/env bash
set -euo pipefail

# One-time setup: deploy to Cloud Run on every push to main (see cloudbuild.yaml).
# First deploy once with deploy-cloud-run.sh. Uses a GitHub connection the project already has,
# or makes one, which takes one approval in the browser.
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

trigger_exists() {
  gcloud builds triggers describe "$TRIGGER" --project="$PROJECT_ID" --region="$1" >/dev/null 2>&1
}

create_trigger() { # region, then the flags that name the repository
  local region="$1"
  shift
  gcloud builds triggers create github --project="$PROJECT_ID" --region="$region" \
    --name="$TRIGGER" \
    --description="Deploy missive-mcp when main changes" \
    --branch-pattern='^main$' \
    --build-config=cloudbuild.yaml \
    --service-account="projects/${PROJECT_ID}/serviceAccounts/${DEPLOYER}" \
    "$@"
}

connection_value() { # region, connection, field
  gcloud builds connections describe "$2" --project="$PROJECT_ID" --region="$1" --format="value($3)" 2>/dev/null || true
}

# Prints "region connection" for a GitHub connection that is ready to use.
find_connection() {
  local region name
  for region in "$REGION" us-east1 us-east4 us-west1; do
    for name in $(gcloud builds connections list --project="$PROJECT_ID" --region="$region" \
      --format='value(name.basename())' 2>/dev/null || true); do
      if [[ -n "$(connection_value "$region" "$name" githubConfig.appInstallationId)" &&
        "$(connection_value "$region" "$name" installationState.stage)" == COMPLETE ]]; then
        echo "$region $name"
        return
      fi
    done
  done
}

# Links the repository through a connection and creates the trigger on it.
use_connection() { # region, connection
  local repo="projects/${PROJECT_ID}/locations/$1/connections/$2/repositories/${REPO_NAME}"
  if ! gcloud builds repositories describe "$REPO_NAME" --connection="$2" --region="$1" --project="$PROJECT_ID" >/dev/null 2>&1; then
    gcloud builds repositories create "$REPO_NAME" --connection="$2" --region="$1" --project="$PROJECT_ID" \
      --remote-uri="https://github.com/${REPO_OWNER}/${REPO_NAME}.git" || return 1
  fi
  create_trigger "$1" --repository="$repo"
}

for region in global "$REGION" us-east1 us-east4 us-west1; do
  if trigger_exists "$region"; then
    echo "Automatic deploys are already on (trigger ${TRIGGER}, ${region})."
    exit 0
  fi
done

echo "Connecting to GitHub..."
if create_trigger global --repo-owner="$REPO_OWNER" --repo-name="$REPO_NAME" >/dev/null 2>&1; then
  : # The repository was already connected to Cloud Build.
else
  read -r CONNECTION_REGION CONNECTION <<<"$(find_connection)" || true
  if [[ -z "${CONNECTION:-}" ]]; then
    CONNECTION_REGION="$REGION"
    CONNECTION=github
    if [[ -z "$(connection_value "$REGION" "$CONNECTION" name)" ]]; then
      # Google's Cloud Build agent keeps the GitHub sign-in in Secret Manager, and needs this role to do so.
      PROJECT_NUMBER="$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')"
      gcloud projects add-iam-policy-binding "$PROJECT_ID" \
        --member="serviceAccount:service-${PROJECT_NUMBER}@gcp-sa-cloudbuild.iam.gserviceaccount.com" \
        --role=roles/secretmanager.admin --condition=None --quiet >/dev/null
      sleep 15
      gcloud builds connections create github "$CONNECTION" --project="$PROJECT_ID" --region="$REGION" >/dev/null
    fi
    SHOWN=""
    for _ in $(seq 120); do
      [[ "$(connection_value "$REGION" "$CONNECTION" installationState.stage)" == COMPLETE ]] && break
      LINK="$(connection_value "$REGION" "$CONNECTION" installationState.actionUri)"
      if [[ -n "$LINK" && "$LINK" != "$SHOWN" ]]; then
        printf '\nOpen this link, approve, and leave this window open:\n%s\n\n' "$LINK"
        SHOWN="$LINK"
      fi
      sleep 5
    done
    if [[ "$(connection_value "$REGION" "$CONNECTION" installationState.stage)" != COMPLETE ]]; then
      echo "GitHub was not approved in time. Run this again to continue."
      exit 1
    fi
  fi
  echo "Using the GitHub connection ${CONNECTION} (${CONNECTION_REGION})."
  if ! use_connection "$CONNECTION_REGION" "$CONNECTION"; then
    echo
    echo "If the error says the repository was not found, give the Google Cloud Build app access to"
    echo "${REPO_NAME} at https://github.com/settings/installations, then run this again."
    exit 1
  fi
fi

echo
echo "Automatic deploys are on: every push to main of ${REPO_OWNER}/${REPO_NAME} goes live after its tests pass."
