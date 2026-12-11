# Linux dev container: Native Shell needs glibc 2.39 and GTK 4.14 (Ubuntu 24.04+).
FROM ubuntu:24.04
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl git build-essential clang pkg-config \
    libgtk-4-dev libwebkitgtk-6.0-dev libgstreamer1.0-dev \
    xdg-desktop-portal-gtk dbus-x11 fonts-inter fonts-dejavu-core adwaita-icon-theme \
    && rm -rf /var/lib/apt/lists/*
USER ubuntu
ENV HOME=/home/ubuntu
RUN curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal
RUN curl -fsSL https://nsh.dev/install.sh | sh
ENV PATH=/home/ubuntu/.local/bin:/home/ubuntu/.cargo/bin:$PATH
WORKDIR /work
