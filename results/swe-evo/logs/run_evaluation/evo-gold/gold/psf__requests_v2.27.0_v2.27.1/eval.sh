#!/bin/bash
set -uxo pipefail
source /opt/miniconda3/bin/activate
conda activate testbed
cd /testbed
git config --global --add safe.directory /testbed
cd /testbed
git status
git show
git -c core.fileMode=false diff 0192aac24123735b3eaf9b08df46429bb770c283
source /opt/miniconda3/bin/activate
conda activate testbed
python -m pip install .

: '>>>>> Start Test Output'
pytest --continue-on-collection-errors -W default::DeprecationWarning -W default::pytest.PytestDeprecationWarning -rA tests/test_utils.py
: '>>>>> End Test Output'
