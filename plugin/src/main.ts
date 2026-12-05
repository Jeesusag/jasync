import { Modal, Notice, Plugin, Setting } from "obsidian";
import { ObsidianJournalStorage } from "./obsidian-storage";
import { OperationJournal } from "./queue";
import { applyMarkdown, LocalConflict } from "./apply-markdown";
import { ObsidianMarkdownVault } from "./obsidian-vault";
import { LinkCoordinator, type DeviceLink } from "./link";
import { Transport, type Requester } from "./transport";
import { PairingSettings } from "./pairing-settings";
import { KeySession } from "./key-session";
import { runSyntheticProbe } from "./synthetic-probe";
import { syncMarkdown } from "./sync-engine";
import type { SyncEngineOptions } from "./sync-engine";
import { preserveLocalConflict } from "./resolve-conflict";
import { retryableSyncError } from "./retry";
import { listNoteHistory,restoreLocalMarkdown } from "./restore-local";
import { excludedPath } from "./scan";

const deviceID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function validLink(value:unknown):value is DeviceLink {
  if(!value || typeof value!=="object" || Array.isArray(value))return false;
  const link=value as Record<string,unknown>;
  return Object.keys(link).sort().join(",")==="deviceId,secretId,serverUrl,vaultId" && typeof link.serverUrl==="string" && typeof link.vaultId==="string" && deviceID.test(link.vaultId) && typeof link.deviceId==="string" && deviceID.test(link.deviceId) && link.secretId===`jasync-${link.deviceId.replace(/-/g,"")}`;
}

// Fetch refuses redirects before credentials can be forwarded to another origin.
// It uses browser CORS; Obsidian requestUrl does not expose a redirect policy.
const strictRequester:Requester=async request=>{
  const controller=new AbortController(),timer=globalThis.setTimeout(()=>controller.abort(),120000);
  try {
    const response=await fetch(request.url,{method:request.method,headers:request.headers,body:request.body,redirect:"error",credentials:"omit",cache:"no-store",signal:controller.signal});
    if(!response.body)return {status:response.status,text:""};
    const reader=response.body.getReader(),parts:Uint8Array[]=[];let size=0;
    try { while(true){const chunk=await reader.read();if(chunk.done)break;size+=chunk.value.byteLength;if(size>35_010_000){await reader.cancel();throw new Error("Response too large");}parts.push(chunk.value);} }
    finally { reader.releaseLock(); }
    const bytes=new Uint8Array(size);let offset=0;for(const part of parts){bytes.set(part,offset);offset+=part.byteLength;}
    return {status:response.status,text:new TextDecoder().decode(bytes)};
  } finally { globalThis.clearTimeout(timer); }
};

/** This command only exercises Web Crypto with synthetic in-memory bytes. */
async function checkCrypto(): Promise<void> {
  if (!globalThis.crypto?.subtle) throw new Error("Web Crypto no está disponible en este dispositivo");
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const source = new TextEncoder().encode("Jasync synthetic test");
  const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, source);
  const result = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, cipher));
  if (result.length !== source.length || result.some((byte, index) => byte !== source[index])) {
    throw new Error("La comprobación criptográfica no coincide");
  }
}

export default class JasyncPlugin extends Plugin {
  deviceLink:DeviceLink|null=null;
  linkCorrupt=false;
  readonly keySession=new KeySession();
  private linker:LinkCoordinator|null=null;
  private probeRunning=false;
  private syncRunning=false;
  private layoutReady=false;
  private alive=true;
  autoSync=false;
  autoPaused=false;
  private autoTimer:number|null=null;
  private statusItem:HTMLElement|null=null;
  private lastSyncAt:Date|null=null;
  private statusMessage="Sin sincronizar";

  async onload(): Promise<void> {
    this.statusItem=this.addStatusBarItem();this.renderStatus();
    this.app.workspace.onLayoutReady(()=>{this.layoutReady=true;this.scheduleAutoSync();});
    const saved:unknown=await this.loadData();
    if(saved!==null && saved!==undefined) {
      if(!saved || typeof saved!=="object" || Array.isArray(saved) || (saved as Record<string,unknown>).version!==1 || !validLink((saved as Record<string,unknown>).deviceLink)) this.linkCorrupt=true;
      else {this.deviceLink=(saved as {deviceLink:DeviceLink}).deviceLink;this.autoSync=(saved as {autoSync?:unknown}).autoSync===true;}
    }
    this.linker=new LinkCoordinator(this.app.secretStorage,{
      get:async()=>{if(this.linkCorrupt)throw new Error("Invalid settings");return this.deviceLink;},
      save:async link=>{await this.saveData({version:1,deviceLink:link,autoSync:this.autoSync});this.deviceLink=link;}
    },strictRequester);
    this.addSettingTab(new PairingSettings(this.app,this));
    this.renderStatus();
    this.addCommand({id:"show-sync-status",name:"Mostrar estado de sincronización",callback:()=>{
      void this.showSyncStatus().catch(()=>new Notice("Jasync: no se pudo leer el estado local; no se han descartado cambios.",10000));
    }});
    this.registerEvent(this.app.vault.on("create",()=>this.scheduleAutoSync()));
    this.registerEvent(this.app.vault.on("modify",()=>this.scheduleAutoSync()));
    this.registerEvent(this.app.vault.on("delete",()=>this.scheduleAutoSync()));
    this.registerEvent(this.app.vault.on("rename",()=>this.scheduleAutoSync()));
    this.registerDomEvent(window,"online",()=>this.scheduleAutoSync());
    this.registerDomEvent(window,"focus",()=>this.scheduleAutoSync());
    this.registerDomEvent(document,"visibilitychange",()=>{if(document.visibilityState==="visible")this.scheduleAutoSync();});
    // Poll the authoritative REST cursor while active; events are hints only.
    this.registerInterval(window.setInterval(()=>this.scheduleAutoSync(),5000));
    this.addCommand({id:"sync-markdown-experimental",name:"Sincronizar Markdown de prueba",callback:()=>{
      const modal=new Modal(this.app);
      modal.titleEl.setText("Sincronización experimental");
      modal.contentEl.createEl("p",{text:"Esta prueba enviará al servidor las notas Markdown nuevas o modificadas y puede aplicar cambios recibidos. Usa únicamente una bóveda de prueba. Los borrados, movimientos y adjuntos no están implementados."});
      new Setting(modal.contentEl).addButton(button=>button.setButtonText("Sincronizar bóveda de prueba").setCta().onClick(()=>{
        modal.close();void this.syncTestVault().then(()=>new Notice("Jasync: ciclo de Markdown de prueba completado.",10000)).catch((error:unknown)=>new Notice(`Jasync: sincronización detenida; revisa los cambios pendientes. ${error instanceof Error?error.message:"Error desconocido"}`,12000));
      })).addButton(button=>button.setButtonText("Cancelar").onClick(()=>modal.close()));
      modal.open();
    }});
    this.addCommand({id:"preserve-conflict-experimental",name:"Conservar edición local en conflicto de prueba",callback:()=>{
      const modal=new Modal(this.app);modal.titleEl.setText("Conservar edición local");
      modal.contentEl.createEl("p",{text:"Se guardará una copia de la edición local y se aplicará la versión remota autenticada a la nota original. Después ejecuta de nuevo la sincronización de prueba. Este procedimiento solo admite conflictos de edición Markdown ya detectados."});
      new Setting(modal.contentEl).addButton(button=>button.setButtonText("Conservar y aplicar").setCta().onClick(()=>{
        modal.close();void this.resolveTestConflict().then(path=>new Notice(`Jasync: edición local conservada en ${path}. Vuelve a sincronizar.`,15000)).catch((error:unknown)=>new Notice(`Jasync: no se resolvió el conflicto. ${error instanceof Error?error.message:"Error desconocido"}`,12000));
      })).addButton(button=>button.setButtonText("Cancelar").onClick(()=>modal.close()));modal.open();
    }});
    this.addCommand({id:"restore-markdown-experimental",name:"Restaurar revisión Markdown de prueba",callback:()=>{
      const modal=new Modal(this.app);modal.titleEl.setText("Restaurar revisión de prueba");
      modal.contentEl.createEl("p",{text:"Consulta el historial de una nota sincronizada e indica una revisión anterior. Se conservará una copia de la nota actual y deberás sincronizar de nuevo."});
      let path="",revision="";
      new Setting(modal.contentEl).setName("Ruta de la nota").addText(input=>input.setPlaceholder("carpeta/nota.md").onChange(value=>{path=value.trim();}));
      const result=modal.contentEl.createEl("p");
      new Setting(modal.contentEl).addButton(button=>button.setButtonText("Consultar historial").onClick(()=>{
        button.setDisabled(true);void this.testHistory(path).then(ids=>{result.setText(ids.length?`Revisiones, de la más reciente a la más antigua: ${ids.join(", ")}`:"No hay revisiones.");button.setDisabled(false);}).catch(()=>{result.setText("No se pudo consultar el historial; comprueba la ruta, conexión y clave.");button.setDisabled(false);});
      }));
      new Setting(modal.contentEl).setName("Número de revisión anterior").addText(input=>input.onChange(value=>{revision=value.trim();}));
      new Setting(modal.contentEl).addButton(button=>button.setButtonText("Conservar copia y restaurar").setCta().onClick(()=>{
        modal.close();void this.restoreTestNote(path,revision).then(copy=>new Notice(`Jasync: versión anterior restaurada. Copia anterior: ${copy}. Vuelve a sincronizar.`,15000)).catch((error:unknown)=>new Notice(`Jasync: no se restauró la nota. ${error instanceof Error?error.message:"Error desconocido"}`,12000));
      })).addButton(button=>button.setButtonText("Cancelar").onClick(()=>modal.close()));modal.open();
    }});
    this.addCommand({
      id: "check-crypto-availability",
      name: "Comprobar disponibilidad de cifrado experimental",
      callback: () => {
        void checkCrypto().then(
          () => new Notice("Jasync: Web Crypto disponible para la prueba sintética. La sincronización aún no está implementada."),
          (error: unknown) => new Notice(`Jasync: prueba fallida: ${error instanceof Error ? error.message : "error desconocido"}`)
        );
      }
    });
    this.addCommand({
      id: "check-journal",
      name: "Comprobar diario experimental",
      callback: () => {void this.showSyncStatus().catch(()=>new Notice("Jasync: no se puede abrir el diario local.",10000));}
    });
    this.addCommand({
      id: "write-journal-probe",
      name: "Guardar prueba sintética del diario",
      callback: () => {
        const directory = `${this.app.vault.configDir}/plugins/jasync`;
        void OperationJournal.load(new ObsidianJournalStorage(this.app.vault.adapter, directory, "probe"))
          .then(journal => journal.enqueue({operationId: "00000000-0000-4000-8000-000000000001", fileId: "00000000-0000-4000-8000-000000000002", baseRevision: "0", kind: "put", protocolVersion: 1, nonce: "AAAAAAAAAAAAAAAA", ciphertext: "AAAAAAAAAAAAAAAAAAAAAA=="}))
          .then(() => new Notice("Jasync: prueba sintética guardada. Cierra Obsidian y compruébala después de volver a abrirlo."))
          .catch((error: unknown) => new Notice(`Jasync: no se pudo guardar la prueba: ${error instanceof Error ? error.message : "error desconocido"}`));
      }
    });
    this.addCommand({
      id: "read-journal-probe",
      name: "Comprobar prueba sintética del diario",
      callback: () => {
        const directory = `${this.app.vault.configDir}/plugins/jasync`;
        void OperationJournal.load(new ObsidianJournalStorage(this.app.vault.adapter, directory, "probe"))
          .then(journal => journal.pending())
          .then(items => new Notice(items.length === 1 && items[0].operationId === "00000000-0000-4000-8000-000000000001" ? "Jasync: prueba sintética recuperada." : "Jasync: no se encontró la prueba sintética esperada."))
          .catch((error: unknown) => new Notice(`Jasync: no se pudo recuperar la prueba: ${error instanceof Error ? error.message : "error desconocido"}`));
      }
    });
    this.addCommand({
      id: "markdown-apply-probe",
      name: "Probar aplicación de Markdown sintético",
      callback: () => {
        void (async () => {
          const path = `jasync-test-${crypto.randomUUID()}.md`;
          const vault = new ObsidianMarkdownVault(this.app.vault);
          await applyMarkdown(vault,path,null,"Contenido sintético inicial.\n",this.app.vault.configDir);
          await applyMarkdown(vault,path,"Contenido sintético inicial.\n","Contenido sintético actualizado.\n",this.app.vault.configDir);
          let rejected = false;
          try { await applyMarkdown(vault,path,"base distinta","No se debe escribir.\n",this.app.vault.configDir); }
          catch (error) { if (!(error instanceof LocalConflict)) throw error; rejected = true; }
          if (!rejected) throw new Error("No se detectó el conflicto sintético");
          new Notice(`Jasync: prueba de Markdown completada. Se conservó ${path}.`,10000);
        })().catch((error: unknown) => new Notice(`Jasync: prueba de Markdown fallida: ${error instanceof Error ? error.message : "error desconocido"}`,10000));
      }
    });
    new Notice("Jasync experimental: solo para bóvedas de prueba.");
  }

  async linkDevice(server:string,code:string,allowLoopback:boolean):Promise<void> {
    if(!this.linker)throw new Error("Plugin is unavailable");
    await this.linker.link(server,code,allowLoopback);
    this.renderStatus();
  }

  recoveryTransport():Transport {
    const link=this.deviceLink;if(!link)throw new Error("Device not linked");
    const token=this.app.secretStorage.getSecret(link.secretId);if(!token)throw new Error("Device credential unavailable");
    return new Transport(link.serverUrl,link.vaultId,token,strictRequester,link.serverUrl.startsWith("http://"));
  }

  async syntheticProbe():Promise<string> {
    if(this.probeRunning || this.syncRunning)throw new Error("Synthetic test already running");
    if(!this.deviceLink)throw new Error("Device not linked");
    this.probeRunning=true;
    try {return await runSyntheticProbe(this.app.vault,this.deviceLink,this.keySession,this.recoveryTransport());}
    finally {this.probeRunning=false;}
  }

  async syncTestVault():Promise<void>{
    if(this.syncRunning || this.probeRunning)throw new Error("Ya hay una prueba en curso");
    if(!this.layoutReady || !this.alive)throw new Error("La bóveda aún no está lista");
    if(!this.keySession.isUnlocked || !this.deviceLink)throw new Error("Vincula el dispositivo y desbloquea la clave primero");
    this.syncRunning=true;this.statusMessage="Sincronizando";this.renderStatus();
    try{
      await syncMarkdown(this.syncOptions());
      this.autoPaused=false;this.lastSyncAt=new Date();this.statusMessage="Markdown sincronizado";
    }catch(error){this.statusMessage="Requiere atención";throw error;}
    finally{this.syncRunning=false;this.renderStatus();}
  }

  private syncOptions():SyncEngineOptions{
    const link=this.deviceLink;if(!link)throw new Error("Device not linked");
    const vault=new ObsidianMarkdownVault(this.app.vault),directory=`${this.app.vault.configDir}/plugins/jasync`;
    return {vaultId:link.vaultId,deviceId:link.deviceId,configDir:this.app.vault.configDir,source:vault,vault,storage:prefix=>new ObsidianJournalStorage(this.app.vault.adapter,directory,prefix),transport:this.recoveryTransport(),deviceKey:(id,purpose)=>this.keySession.deviceKey(id,purpose),isActive:()=>this.alive && this.keySession.isUnlocked,approveNew:true};
  }

  async resolveTestConflict():Promise<string>{
    if(this.syncRunning || this.probeRunning)throw new Error("Ya hay una prueba en curso");
    if(!this.layoutReady || !this.alive || !this.keySession.isUnlocked || !this.deviceLink)throw new Error("La bóveda o la clave no están listas");
    this.syncRunning=true;try{return await preserveLocalConflict(this.syncOptions());}finally{this.syncRunning=false;}
  }

  async testHistory(path:string):Promise<string[]>{
    if(this.syncRunning || this.probeRunning || !this.layoutReady || !this.alive || !this.keySession.isUnlocked || !this.deviceLink)throw new Error("Sync session unavailable");
    this.syncRunning=true;try{return await listNoteHistory(this.syncOptions(),path);}finally{this.syncRunning=false;}
  }

  async restoreTestNote(path:string,revision:string):Promise<string>{
    if(this.syncRunning || this.probeRunning || !this.layoutReady || !this.alive || !this.keySession.isUnlocked || !this.deviceLink)throw new Error("Sync session unavailable");
    this.syncRunning=true;try{return await restoreLocalMarkdown(this.syncOptions(),path,revision);}finally{this.syncRunning=false;}
  }

  get isSyncRunning():boolean{return this.syncRunning;}

  renderStatus():void{
    if(!this.statusItem)return;
    const status=!this.deviceLink?"Sin vincular":!this.keySession.isUnlocked?"Clave bloqueada":this.syncRunning?"Sincronizando":this.autoPaused?"Pausado":this.statusMessage;
    this.statusItem.setText(`Jasync: ${status}`);
  }

  private async showSyncStatus():Promise<void>{
    if(!this.deviceLink){new Notice("Jasync: dispositivo sin vincular.");return;}
    if(this.syncRunning){new Notice("Jasync: sincronización en curso.");return;}
    const directory=`${this.app.vault.configDir}/plugins/jasync`,prefix=`out-${this.deviceLink.deviceId.replace(/-/g,"")}`;
    const pending=await (await OperationJournal.load(new ObsidianJournalStorage(this.app.vault.adapter,directory,prefix))).pending();
    const unsupported=this.app.vault.getFiles().filter(file=>!excludedPath(file.path,this.app.vault.configDir) && !file.path.toLowerCase().endsWith(".md")).length;
    const when=this.lastSyncAt?this.lastSyncAt.toLocaleString():"sin confirmación en esta sesión";
    new Notice(`Jasync: ${pending.length} operación(es) en cola; puede haber cambios aún no explorados. ${unsupported} archivo(s) no Markdown no se sincronizan. Último ciclo: ${when}. ${this.keySession.isUnlocked?"Clave desbloqueada.":"Clave bloqueada."}`,12000);
  }

  async setAutoSync(enabled:boolean):Promise<void>{
    if(!this.deviceLink)throw new Error("Device not linked");
    await this.saveData({version:1,deviceLink:this.deviceLink,autoSync:enabled});
    this.autoSync=enabled;this.autoPaused=false;
    if(!enabled && this.autoTimer!==null){window.clearTimeout(this.autoTimer);this.autoTimer=null;}
    if(enabled)this.scheduleAutoSync();
  }

  scheduleAutoSync(delay=1500):void{
    if(!this.alive || !this.layoutReady || !this.autoSync || this.autoPaused || !this.keySession.isUnlocked)return;
    // Keep an existing timer, including the longer retry delay after outages.
    if(this.autoTimer!==null)return;
    this.autoTimer=window.setTimeout(()=>{
      this.autoTimer=null;
      if(!this.alive || !this.autoSync || this.autoPaused || !this.keySession.isUnlocked)return;
      if(this.syncRunning || this.probeRunning){this.scheduleAutoSync();return;}
      void this.syncTestVault().catch((error:unknown)=>{
        if(retryableSyncError(error)){this.scheduleAutoSync(15000);return;}
        this.autoPaused=true;this.renderStatus();new Notice("Jasync: sincronización automática pausada. Revisa el conflicto o el error y ejecuta una sincronización manual.",12000);
      });
    },delay);
  }

  onunload():void { this.alive=false;if(this.autoTimer!==null)window.clearTimeout(this.autoTimer);this.keySession.lock(); }
}
