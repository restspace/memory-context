#!/bin/bash
set -uxo pipefail
source /opt/miniconda3/bin/activate
conda activate testbed
cd /testbed
git config --global --add safe.directory /testbed
cd /testbed
git status
git show
git -c core.fileMode=false diff 91dd42529b9ecd7139926ebadbf56a8f6150991f
source /opt/miniconda3/bin/activate
conda activate testbed
python -m pip install --no-deps -e .

: '>>>>> Start Test Output'
pytest --continue-on-collection-errors -W default::DeprecationWarning -W default::pytest.PytestDeprecationWarning -n0 -rA  --color=no conftest.py dask/array/tests/test_array_core.py dask/array/tests/test_fft.py dask/array/tests/test_linalg.py dask/array/tests/test_masked.py dask/array/tests/test_random.py dask/array/tests/test_reductions.py dask/array/tests/test_routines.py dask/bag/tests/test_bag.py dask/bytes/tests/test_http.py dask/bytes/tests/test_s3.py dask/conftest.py dask/dataframe/_testing.py dask/dataframe/io/tests/test_demo.py dask/dataframe/io/tests/test_io.py dask/dataframe/io/tests/test_parquet.py dask/dataframe/tests/test_arithmetics_reduction.py dask/dataframe/tests/test_dataframe.py dask/dataframe/tests/test_groupby.py dask/dataframe/tests/test_indexing.py dask/dataframe/tests/test_multi.py dask/dataframe/tests/test_numeric.py dask/dataframe/tests/test_reshape.py dask/dataframe/tests/test_rolling.py dask/dataframe/tests/test_shuffle.py dask/dataframe/tests/test_ufunc.py dask/dataframe/tseries/tests/test_resample.py dask/tests/test_backends.py dask/tests/test_base.py dask/tests/test_ci.py dask/tests/test_distributed.py dask/tests/test_graph_manipulation.py dask/tests/test_highgraph.py dask/tests/test_layers.py dask/tests/test_order.py dask/tests/test_sizeof.py dask/tests/test_tokenize.py dask/tests/test_typing.py dask/tests/test_utils.py
: '>>>>> End Test Output'
