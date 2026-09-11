FROM maven:3.9.9-eclipse-temurin-17 AS build
WORKDIR /app
COPY pom.xml ./
RUN mvn -q -DskipTests dependency:go-offline
COPY src ./src
RUN mvn -q -DskipTests package

FROM eclipse-temurin:17-jre-alpine
WORKDIR /app
COPY --from=build /app/target/pdf-signing-sidecar-1.0.0.jar ./pdf-signing-sidecar.jar
EXPOSE 8080
USER 10001
ENTRYPOINT ["java", "-jar", "/app/pdf-signing-sidecar.jar"]
