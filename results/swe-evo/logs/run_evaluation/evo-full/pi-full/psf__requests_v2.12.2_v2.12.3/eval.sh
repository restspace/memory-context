#!/bin/bash
set -uxo pipefail
source /opt/miniconda3/bin/activate
conda activate testbed
cd /testbed
git config --global --add safe.directory /testbed
cd /testbed
git status
git show
git -c core.fileMode=false diff ca15d4808734c86801c8f3d80c9152c35a163dc3
source /opt/miniconda3/bin/activate
conda activate testbed
python -m pip install .

: '>>>>> Start Test Output'
pytest --continue-on-collection-errors -W default::DeprecationWarning -W default::pytest.PytestDeprecationWarning -rA tests/test_requests.py
: '>>>>> End Test Output'
