FROM public.ecr.aws/lambda/python:3.11

# Bake the git commit SHA into the image so the lambda can tag each post
# with the exact code version that produced it. Default `unknown` keeps
# local builds working when no --build-arg is passed.
ARG GIT_COMMIT=unknown
ENV GIT_COMMIT=$GIT_COMMIT

# Copy requirements first for layer caching
COPY requirements.txt ${LAMBDA_TASK_ROOT}/

RUN pip install --no-cache-dir -r ${LAMBDA_TASK_ROOT}/requirements.txt

# Copy application code
COPY . ${LAMBDA_TASK_ROOT}/

# Lambda handler
CMD ["handler.lambda_handler"]
