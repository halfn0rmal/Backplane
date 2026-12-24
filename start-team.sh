#!/bin/sh
# Linux: starts the hub and all agents, or only the agents named as arguments.
case $0 in */*) cd "${0%/*}" ;; esac
exec node scripts/start-team-linux.js "$@"
