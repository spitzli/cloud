FROM nginxinc/nginx-unprivileged:stable-alpine@sha256:f5116ed4606f3eb015dd4a8e28cb9b351476dc0ad4bc6e9f93b19cec130cdf03
COPY nginx.conf /etc/nginx/nginx.conf
COPY storybook-static/ /usr/share/nginx/html/
USER 65532:65532
EXPOSE 8080
ENTRYPOINT ["nginx", "-g", "daemon off;"]
