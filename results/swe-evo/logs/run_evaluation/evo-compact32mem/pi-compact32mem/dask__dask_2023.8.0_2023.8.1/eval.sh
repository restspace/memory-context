#!/bin/bash
set -uxo pipefail
source /opt/miniconda3/bin/activate
conda activate testbed
cd /testbed
git config --global --add safe.directory /testbed
cd /testbed
git status
git show
git -c core.fileMode=false diff ca4d1d5830a2efe9650aa6485302193c2aacaf7b
source /opt/miniconda3/bin/activate
conda activate testbed
python -m pip install --no-deps -e .
pip install 'pandas<2.0'

: '>>>>> Start Test Output'
pytest --continue-on-collection-errors -W default::DeprecationWarning -W default::pytest.PytestDeprecationWarning -n0 -rA  --color=no dask/dataframe/io/tests/test_csv.py dask/dataframe/tests/test_dataframe.py dask/dataframe/tests/test_groupby.py dask/tests/test_system.py
: '>>>>> End Test Output'
