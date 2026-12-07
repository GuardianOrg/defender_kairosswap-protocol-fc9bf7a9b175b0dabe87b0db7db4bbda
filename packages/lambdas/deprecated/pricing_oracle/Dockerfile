FROM public.ecr.aws/lambda/python:3.11

# Copy requirements first for layer caching
COPY requirements.txt ${LAMBDA_TASK_ROOT}/

# Use --only-binary for scientific packages to avoid source builds
RUN pip install --no-cache-dir --only-binary numpy,scipy,scikit-learn,pandas,pyarrow \
    -r ${LAMBDA_TASK_ROOT}/requirements.txt

# Copy application code (exclude tests)
COPY . ${LAMBDA_TASK_ROOT}/

# Lambda handler
CMD ["handler.lambda_handler"]
