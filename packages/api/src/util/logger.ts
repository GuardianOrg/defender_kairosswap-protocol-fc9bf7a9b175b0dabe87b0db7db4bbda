type LogLevel = "info" | "error" | "warn" | "debug";

const logger = (message: any, level: LogLevel = "info") => {
  console.log({ message, level });
};

export default logger;
