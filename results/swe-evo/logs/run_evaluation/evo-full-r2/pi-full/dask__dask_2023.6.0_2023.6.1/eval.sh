#!/bin/bash
set -uxo pipefail
source /opt/miniconda3/bin/activate
conda activate testbed
cd /testbed
git config --global --add safe.directory /testbed
cd /testbed
git status
git show
git -c core.fileMode=false diff 853a6b0db11c17c6b36a54057fbd9b240b747919
source /opt/miniconda3/bin/activate
conda activate testbed
python -m pip install --no-deps -e .
pip install 'pandas<2.0'
pip install 'distributed==2023.6.0'

: '>>>>> Start Test Output'
pytest --continue-on-collection-errors -W default::DeprecationWarning -W default::pytest.PytestDeprecationWarning -n0 -rA  --color=no dask/array/tests/test_rechunk.py dask/bag/tests/test_bag.py dask/dataframe/io/tests/test_csv.py dask/dataframe/tests/test_dataframe.py dask/dataframe/tests/test_groupby.py dask/dataframe/tests/test_shuffle.py dask/tests/test_cli.py dask/tests/test_distributed.py dask/tests/test_highgraph.py dask/tests/test_utils.py
: '>>>>> End Test Output'
