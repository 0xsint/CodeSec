FROM debian:bookworm-slim
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends openssh-server nodejs git procps libssl3 && mkdir -p /run/sshd && useradd -m -s /bin/bash me && echo 'me:right' | chpasswd
RUN mkdir -p /srv/app/src && printf 'const cp = require("child_process");\nmodule.exports = (req) => { cp.exec("ls " + req.query.dir); };\n' > /srv/app/bad.js && printf 'console.log("ran in", process.cwd());\n' > /srv/app/src/hi.js && printf '{"name":"app","dependencies":{"lodash":"4.17.1"}}' > /srv/app/package.json && chown -R me /srv/app
CMD ["/usr/sbin/sshd","-D","-e"]
