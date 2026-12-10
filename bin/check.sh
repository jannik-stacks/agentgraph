#!/bin/sh
# Runs the whole check: the tests with coverage alongside the static checks and the studio build. Fails when either side fails.
cd "$(dirname "$0")/.."
npm run -s build
vitest run --coverage --reporter=default --reporter=./bin/slow-tests.mjs &
tests=$!
npm run -s check:static && npm --prefix studio run -s build
rest=$?
wait $tests
tested=$?
[ $rest -eq 0 ] && [ $tested -eq 0 ]
code=$?
echo "check: exit $code"
exit $code
