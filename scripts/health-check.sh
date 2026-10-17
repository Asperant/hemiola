#!/bin/sh
set -eu
systemctl --user is-active ai-orchestrator.service
orchestrator doctor
