#!/bin/bash
set -uxo pipefail
source /opt/miniconda3/bin/activate
conda activate testbed
cd /testbed
git config --global --add safe.directory /testbed
cd /testbed
git status
git show
git -c core.fileMode=false diff 3ef47422b9f830f81562960ef549778819498aa1
source /opt/miniconda3/bin/activate
conda activate testbed
python -m pip install --no-deps -e .
pip install 'pandas<2.0'

: '>>>>> Start Test Output'
pytest --continue-on-collection-errors -W default::DeprecationWarning -W default::pytest.PytestDeprecationWarning -n0 -rA  --color=no dask/array/tests/test_array_core.py dask/array/tests/test_creation.py dask/array/tests/test_testing.py dask/dataframe/io/tests/test_csv.py dask/dataframe/io/tests/test_demo.py dask/dataframe/tests/test_format.py dask/dataframe/tests/test_groupby.py dask/dataframe/tests/test_rolling.py dask/diagnostics/tests/test_profiler.py dask/tests/test_base.py dask/tests/test_cli.py dask/tests/test_spark_compat.py dask/tests/test_threaded.py
: '>>>>> End Test Output'
