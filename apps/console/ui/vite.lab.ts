import {resolve} from 'node:path';
import {sveltekit} from '@sveltejs/kit/vite';
import {defineConfig} from 'vite';

// Separate dev-only cache and generated routes from any running Console session.
const app=import.meta.dirname;
const example=process.env.VITE_PLUGIN_EXAMPLE;
if(example&&!/^[a-z][a-z0-9-]+$/.test(example))throw Error("Invalid SDK name");
const slot=example?"starter-"+example:"demo";
export default defineConfig({
  envDir:false,
  cacheDir:'node_modules/.vite-lab/'+slot,
  plugins:[sveltekit({outDir:'.svelte-kit-lab/'+slot}),{
    name:"plugin-lab-ready",
    configureServer(server){
      server.middlewares.use("/__lab-ready",(_req,res)=>{
        res.setHeader("Content-Type","text/plain");
        res.end(process.env.VITE_PLUGIN_ORIGIN);
      });
    }
  }],
  server:{
    watch:{ignored:[resolve(app,'build')+'/**']},
    fs:{
      strict:true,
      allow:[app,resolve(app,'../../../node_modules'),resolve(app,'../../../packages')],
      deny:['**/lab/*/fixture.ts','**/.sandbox/**','**/.git/**','**/.env','**/.env.*','**/*.{pem,crt,key}'],
    },
  },
});
