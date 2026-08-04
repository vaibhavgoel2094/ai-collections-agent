#!/bin/zsh

cd "$(dirname "$0")" || exit 1

if curl --silent --fail http://127.0.0.1:4173/health >/dev/null 2>&1; then
  open http://127.0.0.1:4173
  exit 0
fi

(while ! curl --silent --fail http://127.0.0.1:4173/health >/dev/null 2>&1; do sleep 0.2; done; open http://127.0.0.1:4173) &
npm start

