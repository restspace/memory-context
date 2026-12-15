#!/bin/bash
set -uxo pipefail
source /opt/miniconda3/bin/activate
conda activate testbed
cd /testbed
git config --global --add safe.directory /testbed
cd /testbed
git status
git show
git -c core.fileMode=false diff 216c7c9393d8df1014a911eceb797502999e8a51
source /opt/miniconda3/bin/activate
conda activate testbed
python -m pip install --no-deps -e .
pip install 'pandas<2.0'

: '>>>>> Start Test Output'
pytest --continue-on-collection-errors -W default::DeprecationWarning -W default::pytest.PytestDeprecationWarning -n0 -rA  --color=no dask/array/tests/test_reductions.py dask/dataframe/io/tests/test_csv.py dask/dataframe/io/tests/test_json.py dask/dataframe/tests/test_dataframe.py dask/dataframe/tests/test_merge_column_and_index.py dask/dataframe/tests/test_multi.py dask/tests/test_config.py
: '>>>>> End Test Output'
