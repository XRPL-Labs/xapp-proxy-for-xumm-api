module.exports = {
  apps: [{
    name: 'XAPP_PROXY',
    script: 'index.js',
    // watch is off on purpose: with watch on, a `git pull` restarts the app before `npm ci` has run
    watch: false,
    // ONE instance: the sessions (who signed in, which sign requests belong to whom) live in the memory of the process
    instances: 1,
    // fork mode + interpreter: in cluster mode pm2 runs the app with the Node version of the pm2 daemon itself.
    // XAPP_PROXY_NODE = full path of a Node 22+ binary (for example ~/.nvm/versions/node/v24.x.y/bin/node)
    exec_mode: 'fork',
    interpreter: process.env.XAPP_PROXY_NODE || 'node',
    env: {
      PORT: 4000,
      DEBUG: 'xapp*'
    }
  }]
}
