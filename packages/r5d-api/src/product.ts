export interface ProductProject {id:string;slug:string;name:string;ownerId:string}
export interface ProductSession {id:string;projectId:string|null;branchName:string|null;name:string|null;state:string|null}
/** User-facing product client. A scoped environment token never authorizes infrastructure. */
export class R5dClient {
  readonly origin:string;
  constructor(origin:string,private readonly token:()=>string|Promise<string>){const url=new URL(origin);if(url.protocol!=="https:"&&!["localhost","127.0.0.1"].includes(url.hostname))throw new Error("HTTPS origin required");if(url.username||url.password||url.search||url.hash||url.pathname!=="/")throw new Error("Invalid origin");this.origin=url.origin;}
  async request<T>(path:string,method="GET",body?:unknown):Promise<T>{
    if(!path.startsWith("/api/")||path.includes("\\"))throw new Error("Invalid API path");
    const response=await fetch(this.origin+path,{method,redirect:"error",headers:{authorization:`Bearer ${await this.token()}`,"content-type":"application/json"},body:body===undefined?undefined:JSON.stringify(body)});
    const result=await response.json();if(!response.ok)throw new Error(result.error??`Request failed (${response.status})`);return result as T;
  }
  projects(){return this.request<{projects:ProductProject[]}>("/api/product/projects");}
  sessions(){return this.request<{sessions:ProductSession[]}>("/api/product/sessions");}
  createSession(input:{id:string;projectId:string;branchName?:string;name?:string}){return this.request<ProductSession>("/api/product/sessions","POST",input);}
  prompt(sessionId:string,input:{id:string;kind:"prompt"|"steer"|"stop";payload:unknown}){return this.request(`/api/v1/sessions/${encodeURIComponent(sessionId)}/inputs`,"POST",input);}
  nodes(sessionId:string,after=0){return this.request<{nodes:import("./runtime/index").RuntimeNode[];nextCursor:number}>(`/api/v1/sessions/${encodeURIComponent(sessionId)}/nodes?after=${after}`);}
}
