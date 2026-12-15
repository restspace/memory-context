#!/bin/bash
set -uxo pipefail
source /opt/miniconda3/bin/activate
conda activate testbed
cd /testbed
git config --global --add safe.directory /testbed
cd /testbed
git status
git show
git -c core.fileMode=false diff e131d53a07da080c2ba642775efa9e81cb2cf0ba
source /opt/miniconda3/bin/activate
conda activate testbed
export PATH="$HOME/.local/bin:$PATH"; pdm add pre-commit; make install;

: '>>>>> Start Test Output'
pytest --continue-on-collection-errors -W default::DeprecationWarning -W default::pytest.PytestDeprecationWarning -rA --tb=short -vv -o console_output_style=classic --no-header tests/test_discriminated_union.py
: '>>>>> End Test Output'
