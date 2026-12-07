FROM public.ecr.aws/lambda/nodejs:22

# Create app directory
RUN mkdir -p /var/task
WORKDIR /var/task

# Install app dependencies
# A wildcard is used to ensure both package.json AND package-lock.json are copied
# where available (npm@5+)
COPY package*.json ./

# Install dependencies
RUN npm install

# If you are building your code for production
# RUN npm ci --only=production

# Bundle app source
COPY . .

# Adjust tsconfig.json to output compiled JS files directly into /var/task
# This is done by changing the outDir in tsconfig.json through command
RUN npm install -g typescript
RUN tsc --outDir . --rootDir .

# Set the working directory to the 'dist' folder
WORKDIR /var/task/dist

# List the contents of the current directory to verify
RUN ls -la

# Define the command to run your app
# Adjust 'lambdaHandler' if your exported handler has a different name or path
CMD [ "get_swap_market_data.lambdaHandler" ]
