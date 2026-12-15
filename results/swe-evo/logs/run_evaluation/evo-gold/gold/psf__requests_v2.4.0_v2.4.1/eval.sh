#!/bin/bash
set -uxo pipefail
source /opt/miniconda3/bin/activate
conda activate testbed
cd /testbed
git config --global --add safe.directory /testbed
cd /testbed
git status
git show
git -c core.fileMode=false diff 95161ed313db11296c3bd473336340dbb19bb347
source /opt/miniconda3/bin/activate
conda activate testbed
python -m pip install .

: '>>>>> Start Test Output'
pytest --continue-on-collection-errors -W default::DeprecationWarning -W default::pytest.PytestDeprecationWarning -rA test_requests.py
: '>>>>> End Test Output'
