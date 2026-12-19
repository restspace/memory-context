#!/bin/bash
set -uxo pipefail
source /opt/miniconda3/bin/activate
conda activate testbed
cd /testbed
git config --global --add safe.directory /testbed
cd /testbed
git status
git show
git -c core.fileMode=false diff d54dcfd8e4cceecdbf818a48bbc712854dda906e
source /opt/miniconda3/bin/activate
conda activate testbed
python -m pip install 'numpy<2.0'; python -m pip install --upgrade Cython; python -m pip install -r requirements-dev.txt; python -m pip install -e .

: '>>>>> Start Test Output'
pytest --continue-on-collection-errors -W default::DeprecationWarning -W default::pytest.PytestDeprecationWarning -n0 -rA modin/pandas/test/test_groupby.py
: '>>>>> End Test Output'
