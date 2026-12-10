import { Modal, Notice, Plugin, Setting, TFile, TFolder } from "obsidian";
import { ObsidianJournalStorage } from "./obsidian-storage";
import { OperationJournal } from "./queue";
import { DownloadJournal } from "./download";
import { applyMarkdown, LocalConflict } from "./apply-markdown";
import { ObsidianMarkdownVault } from "./obsidian-vault";
import { LinkCoordinator, type DeviceLink } from "./link";
import type { RetryPairingView } from "./retry-pairing-journal";
import { Transport,serverRoot } from "./transport";
import { strictRequester } from "./network-request";
import { PairingSettings } from "./pairing-settings";
import { KeySession } from "./key-session";
import { runSyntheticProbe } from "./synthetic-probe";
import type { SyncEngineOptions } from "./sync-engine";
import { preserveLocalConflict } from "./resolve-conflict";
import { syncWithConflictCopies } from "./sync-conflict-cycle";
import { OfflineStagingError,SyncCheckpointError,retryableSyncError,syncFailureStatus } from "./retry";
import { LocalScanReviewError,localScanIssueLabel,localScanReviewMessage } from "./local-scan-review";
import { readSyncTime,recordSyncTime } from "./sync-time";
import { runtimeOriginHint } from "./runtime-origin";
import { probeKeyAgreement,probeSignatures } from "./key-agreement-probe";
import { listNoteHistory,restoreLocalMarkdown } from "./restore-local";
import { excludedPath } from "./scan";
import { AttachmentReviewPrepared,GuardedBinaryVault } from "./guarded-binary-vault";
import { copyRemoteAttachmentForReview,prepareQueuedAttachmentForReview,previewQueuedAttachmentForReview } from "./resolve-attachment-conflict";
import { prepareHistoricalAttachment } from "./restore-attachment";
import { enqueueExplicitPathChange,recordObservedDelete,recordObservedFolderChange,recordObservedMove } from "./local-path-operation";
import type { ExplicitPathChange } from "./local-path-operation";
import { preparePathReview } from "./review-path-operation";
import { enqueueDeletedRestore,prepareDeletedRestore } from "./restore-deleted";
import { LiveNotifications } from "./live-notifications";
import { probeNotifications } from "./notification-probe";
import { prepareSnapshotReview } from "./snapshot-review";
import { preserveNonportableRemote } from "./review-nonportable";
import { snapshotPending } from "./snapshot-bootstrap";
import { prepareInitialQueuedReview } from "./initial-queue-review";
import { prepareInitialCollisionReview } from "./initial-collision-review";
import { resolveInitialCollision } from "./initial-collision-resolve";
import type { ObservedPathEvent } from "./observed-path-buffer";
import { ObservedPathJournal } from "./observed-path-journal";
import { ObservedPathWorker } from "./observed-path-worker";
import { LockedPathGuard } from "./locked-path-guard";
import { listPreservedOperations,preparePreservedOperation } from "./preserved-operation";

const deviceID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function validLink(value:unknown):value is DeviceLink {
  if(!value || typeof value!=="object" || Array.isArray(value))return false;
  const link=value as Record<string,unknown>;
  if(Object.keys(link).sort().join(",")!=="deviceId,secretId,serverUrl,vaultId" || typeof link.serverUrl!=="string" || link.serverUrl.length>4096 || typeof link.vaultId!=="string" || !deviceID.test(link.vaultId) || typeof link.deviceId!=="string" || !deviceID.test(link.deviceId) || link.secretId!==`jasync-${link.deviceId.replace(/-/g,"")}`)return false;
  try{return serverRoot(link.serverUrl,true)===link.serverUrl;}catch{return false;}
}
function sameSettings(value:unknown,link:DeviceLink,autoSync:boolean,attachmentsEnabled:boolean):boolean{
  if(!value || typeof value!=="object" || Array.isArray(value))return false;
  const saved=value as Record<string,unknown>,actual=saved.deviceLink;
  return Object.keys(saved).sort().join(",")==="attachmentsEnabled,autoSync,deviceLink,version" && saved.version===1 && saved.autoSync===autoSync && saved.attachmentsEnabled===attachmentsEnabled && validLink(actual) && actual.serverUrl===link.serverUrl && actual.vaultId===link.vaultId && actual.deviceId===link.deviceId && actual.secretId===link.secretId;
}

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
  attachmentsEnabled=false;
  autoPaused=false;
  private autoTimer:number|null=null;
  private autoTimerGeneration=0;
  private statusItem:HTMLElement|null=null;
  private lastSyncAt:Date|null=null;
  private syncTimeFault=false;
  private statusMessage="Sin sincronizar";
  private localScanReview:{error:LocalScanReviewError;active:()=>boolean}|null=null;
  private observedMoves:ObservedPathEvent[]=[];
  private observedBlocked=false;
  private observedFault=false;
  private observedWorker:ObservedPathWorker|null=null;
  private observedLoad:Promise<void>|null=null;
  private observedWrites:Promise<void>=Promise.resolve();
  private observedSaving=0;
  private observedGeneration=0;
  private lockedGuard:LockedPathGuard|null=null;
  private lockedWrites:Promise<void>=Promise.resolve();
  private lockedSaving=0;
  private lockedReviewRequired=false;
  private lockedReviewInProgress=false;
  private moveTimer:number|null=null;
  private notifications:LiveNotifications|null=null;
  private settingsWrites:Promise<void>=Promise.resolve();
  private settingsFault=false;
  private settingsReady=false;
  private settingsGuard:LockedPathGuard|null=null;
  private syncReviewGuard:LockedPathGuard|null=null;
  private syncReviewRequired=false;

  /** Serialize the complete settings record, including pairing, so concurrent
   * changes cannot overwrite one another with stale values. A rejected write
   * may still have reached disk; do not continue with uncertain settings. */
  private updateSettings(change:()=>Promise<void>):Promise<void>{
    const task=this.settingsWrites.then(async()=>{
      if(!this.settingsReady || this.settingsFault)throw new Error("La configuración requiere revisión y recarga");
      await change();
    });
    this.settingsWrites=task.then(()=>undefined,()=>undefined);
    return task;
  }
  private async persistSettings(link:DeviceLink,autoSync:boolean,attachmentsEnabled:boolean):Promise<void>{
    try{
      const guard=this.settingsGuard;if(!guard)throw new Error("Settings guard unavailable");
      await guard.observe();const marker=await guard.snapshot();
      await this.saveData({version:1,deviceLink:link,autoSync,attachmentsEnabled});
      if(!sameSettings(await this.loadData(),link,autoSync,attachmentsEnabled))throw new Error("Settings readback differs");
      await guard.acknowledge(marker.generation);
    }
    catch(error){
      this.settingsFault=true;this.autoPaused=true;this.statusMessage="Configuración requiere revisión";
      this.stopNotifications();this.renderStatus();throw error;
    }
  }

  async onload(): Promise<void> {
    this.statusItem=this.addStatusBarItem();this.renderStatus();
    this.app.workspace.onLayoutReady(()=>{this.layoutReady=true;this.scheduleAutoSync();});
    const saved:unknown=await this.loadData();
    if(saved!==null && saved!==undefined) {
      if(!saved || typeof saved!=="object" || Array.isArray(saved) || (saved as Record<string,unknown>).version!==1 || !validLink((saved as Record<string,unknown>).deviceLink) || ((saved as Record<string,unknown>).autoSync!==undefined && typeof (saved as Record<string,unknown>).autoSync!=="boolean") || ((saved as Record<string,unknown>).attachmentsEnabled!==undefined && typeof (saved as Record<string,unknown>).attachmentsEnabled!=="boolean")) this.linkCorrupt=true;
      else {this.deviceLink=(saved as {deviceLink:DeviceLink}).deviceLink;this.autoSync=(saved as {autoSync?:unknown}).autoSync===true;this.attachmentsEnabled=(saved as {attachmentsEnabled?:unknown}).attachmentsEnabled===true;}
    }
    this.settingsGuard=new LockedPathGuard(new ObsidianJournalStorage(this.app.vault.adapter,`${this.app.vault.configDir}/plugins/jasync`,"settings-guard"));
    try{if((await this.settingsGuard.snapshot()).dirty){this.settingsFault=true;this.autoPaused=true;}}
    catch{this.settingsFault=true;this.autoPaused=true;}
    this.syncReviewGuard=new LockedPathGuard(new ObsidianJournalStorage(this.app.vault.adapter,`${this.app.vault.configDir}/plugins/jasync`,"sync-review"));
    try{this.syncReviewRequired=(await this.syncReviewGuard.snapshot()).dirty;}
    catch{this.syncReviewRequired=true;}
    if(this.syncReviewRequired){this.autoPaused=true;this.statusMessage="Sincronización anterior requiere revisión";}
    this.settingsReady=true;
    this.linker=new LinkCoordinator(this.app.secretStorage,{
      get:async()=>{if(this.linkCorrupt)throw new Error("Invalid settings");return this.deviceLink;},
      save:link=>this.updateSettings(async()=>{await this.persistSettings(link,this.autoSync,this.attachmentsEnabled);this.deviceLink=link;})
    },strictRequester);
    this.addSettingTab(new PairingSettings(this.app,this));
    this.renderStatus();
    this.addCommand({id:"show-sync-status",name:"Mostrar estado de sincronización",callback:()=>{
      void this.showSyncStatus().catch(()=>this.showStatusReadError());
    }});
    this.addCommand({id:"show-local-device-identity",name:"Mostrar identidad de este dispositivo",callback:()=>{
      const link=this.deviceLink;
      if(!this.alive || !this.settingsReady || this.settingsFault || this.linkCorrupt || !validLink(link)){
        new Notice("Jasync: no hay una identidad local disponible y confirmada. Revisa la vinculación y la configuración.",12000);return;
      }
      const modal=new Modal(this.app);modal.titleEl.setText("Identidad de este dispositivo");
      modal.contentEl.createEl("p",{text:"Identificadores de la configuración local, sin consultar el servidor. Compara ambos con el inventario antes de administrar un dispositivo. Esto no confirma que siga autorizado."});
      modal.contentEl.createEl("p",{text:`Bóveda: ${link.vaultId}`});
      modal.contentEl.createEl("p",{text:`Este dispositivo: ${link.deviceId}`});modal.open();
    }});
    this.addCommand({id:"show-runtime-origin",name:"Mostrar diagnóstico de origen de conexión",callback:()=>{
      const modal=new Modal(this.app);modal.titleEl.setText("Diagnóstico de origen");
      modal.contentEl.createEl("p",{text:"Pista local de este entorno, sin contactar al servidor. La cabecera Origin real puede ser distinta, especialmente en móviles; confírmala antes de cambiar CORS o WebSocket."});
      modal.contentEl.createEl("p",{text:`Origen observado: ${runtimeOriginHint(window.location)}`});modal.open();
    }});
    this.addCommand({id:"probe-key-agreement",name:"Comprobar compatibilidad criptográfica experimental",callback:()=>{
      void Promise.all([probeKeyAgreement(globalThis.crypto?.subtle),probeSignatures(globalThis.crypto?.subtle)]).then(([result,signatures])=>{
        if(!this.alive)return;
        const modal=new Modal(this.app);modal.titleEl.setText("Compatibilidad criptográfica experimental");
        modal.contentEl.createEl("p",{text:"Prueba local con claves temporales. No contacta al servidor ni activa la rotación de claves. El resultado no demuestra que el protocolo completo sea compatible o seguro."});
        modal.contentEl.createEl("p",{text:`X25519: ${result.x25519?"comprobado":"no se pudo comprobar"}. ECDH P-256: ${result.p256?"comprobado":"no se pudo comprobar"}. Ed25519: ${signatures.ed25519?"comprobado":"no se pudo comprobar"}. ECDSA P-256: ${signatures.ecdsaP256?"comprobado":"no se pudo comprobar"}.`});modal.open();
      }).catch(()=>{if(this.alive)new Notice("Jasync: no se pudo completar la comprobación criptográfica.",10000);});
    }});
    this.addCommand({id:"probe-notifications",name:"Comprobar conexión de notificaciones",callback:()=>{
      const link=this.deviceLink;
      if(!link || !this.alive || !this.layoutReady || !this.settingsReady || this.settingsFault || this.isSyncRunning || this.probeRunning){new Notice("Jasync: la bóveda o el dispositivo no están listos.");return;}
      this.probeRunning=true;
      const active=()=>this.alive && this.layoutReady && this.settingsReady && !this.settingsFault && this.deviceLink===link;
      void (async()=>probeNotifications(this.recoveryTransport(),url=>new WebSocket(url),active))()
        .then(()=>{if(active())new Notice("Jasync: conexión de notificaciones autenticada.",10000);})
        .catch(()=>{if(active())new Notice("Jasync: no se pudo comprobar la conexión de notificaciones. Revisa conexión, certificado y origen permitido.",12000);})
        .finally(()=>{this.probeRunning=false;});
    }});
    this.addCommand({id:"show-local-scan-review",name:"Mostrar archivos que requieren revisión",callback:()=>{
      const saved=this.localScanReview;
      if(!saved || !saved.active()){this.localScanReview=null;new Notice("Jasync: no hay una revisión local disponible en esta sesión.");return;}
      const review=saved.error;
      const modal=new Modal(this.app);modal.titleEl.setText("Archivos que requieren revisión");
      modal.contentEl.createEl("p",{text:"Estas rutas corresponden al último intento y pueden haber cambiado. Revísalas sin borrar versiones ni operaciones pendientes. La lista solo se conserva en memoria mientras la clave esté desbloqueada."});
      for(const issue of review.issues)modal.contentEl.createEl("p",{text:`${localScanIssueLabel(issue.reason)}: ${issue.path}`});
      if(review.total>review.issues.length)modal.contentEl.createEl("p",{text:`Se muestran ${review.issues.length} de ${review.total} rutas. Repite la revisión después de resolverlas.`});
      modal.open();
    }});
    this.addCommand({id:"show-device-capabilities-experimental",name:"Consultar dispositivos y compatibilidad de carpetas",callback:()=>{
      void this.showDeviceCapabilities().catch(()=>new Notice("Jasync: no se pudo consultar el inventario. Revisa la conexión y la versión del servidor.",12000));
    }});
    this.addCommand({id:"retry-observed-path-experimental",name:"Reintentar cambio de ruta observado",callback:()=>{
      if(this.observedFault){new Notice("Jasync: el diario de rutas requiere recuperación; conserva los archivos y revisa el almacenamiento.",12000);return;}
      if(this.lockedReviewRequired){new Notice("Jasync: primero revisa los cambios de ruta que no se pudieron registrar con seguridad.",12000);return;}
      if(!this.observedMoves.length){new Notice("Jasync: no hay cambios observados pendientes.");return;}
      this.observedBlocked=false;this.scheduleObservedMoves(0);
      new Notice("Jasync: se reintentará el cambio observado; si requiere revisión, la sincronización permanecerá pausada.",10000);
    }});
    this.addCommand({id:"review-locked-paths-experimental",name:"Confirmar revisión de cambios de ruta",callback:()=>{
      void (async()=>{
        if(!this.alive || !this.keySession.isUnlocked || !this.deviceLink)throw new Error("Desbloquea la clave primero");
        await this.lockedWrites;const guard=this.getLockedPathGuard(),state=await guard.snapshot();
        if(!state.dirty)throw new Error("No hay cambios de ruta pendientes de revisión");
        const generation=this.observedGeneration,modal=new Modal(this.app);modal.titleEl.setText("Revisar cambios de ruta");
        modal.contentEl.createEl("p",{text:"Se observaron movimientos o borrados mientras la clave estaba bloqueada o no se pudo guardar un cambio de ruta. Es posible que Jasync no haya guardado las rutas. Antes de confirmar, revisa toda la bóveda, conserva las variantes y registra explícitamente los movimientos o borrados que correspondan. La sincronización permanece detenida hasta completar esta revisión."});
        new Setting(modal.contentEl).addButton(button=>button.setButtonText("Ya revisé y concilié las rutas").onClick(()=>{
          button.setDisabled(true);void (async()=>{
            await this.acknowledgeLockedPathReview(guard,state.generation,generation);modal.close();new Notice("Jasync: revisión registrada. Vuelve a sincronizar.",10000);
          })().catch((error:unknown)=>new Notice(`Jasync: no se confirmó la revisión. ${error instanceof Error?error.message:"Error desconocido"}`,12000)).finally(()=>button.setDisabled(false));
        })).addButton(button=>button.setButtonText("Cerrar").onClick(()=>modal.close()));modal.open();
      })().catch((error:unknown)=>new Notice(`Jasync: no se abrió la revisión. ${error instanceof Error?error.message:"Error desconocido"}`,12000));
    }});
    this.registerEvent(this.app.vault.on("create",()=>this.scheduleAutoSync(1500,true)));
    this.registerEvent(this.app.vault.on("modify",()=>this.scheduleAutoSync(1500,true)));
    this.registerEvent(this.app.vault.on("delete",file=>{
      if((file instanceof TFile || file instanceof TFolder) && this.alive && this.deviceLink){
        if(this.layoutReady && this.keySession.isUnlocked)this.captureObservedPath({type:file instanceof TFolder?"folder-delete":"delete",path:file.path});else this.captureLockedPath();
      }
      this.scheduleAutoSync(1500,true);
    }));
    this.registerEvent(this.app.vault.on("rename",(file,oldPath)=>{
      if((file instanceof TFile || file instanceof TFolder) && this.alive && this.deviceLink){
        if(this.layoutReady && this.keySession.isUnlocked)this.captureObservedPath({type:file instanceof TFolder?"folder-move":"move",from:oldPath,to:file.path});else this.captureLockedPath();
      }
      this.scheduleAutoSync(1500,true);
    }));
    this.registerDomEvent(window,"online",()=>this.scheduleAutoSync(0,true));
    this.registerDomEvent(window,"offline",()=>this.stopNotifications());
    this.registerDomEvent(window,"focus",()=>this.scheduleAutoSync());
    this.registerDomEvent(document,"visibilitychange",()=>{
      if(document.visibilityState==="visible")this.scheduleAutoSync();
      else{this.stopNotifications();if(this.autoTimer!==null){window.clearTimeout(this.autoTimer);this.autoTimer=null;this.autoTimerGeneration++;}}
    });
    // Poll the authoritative REST cursor while active; events are hints only.
    this.registerInterval(window.setInterval(()=>this.scheduleAutoSync(),5000));
    this.addCommand({id:"sync-markdown-experimental",name:"Sincronizar Markdown de prueba",callback:()=>{
      const modal=new Modal(this.app);
      modal.titleEl.setText("Sincronización experimental");
      modal.contentEl.createEl("p",{text:this.attachmentsEnabled?"Se enviarán notas y adjuntos de prueba. Los adjuntos nuevos pueden recibirse; los reemplazos remotos se detienen para revisión. Los cambios de ruta remotos requieren revisión manual.":"Esta prueba enviará notas Markdown nuevas o modificadas y puede aplicar cambios recibidos. Usa solo una bóveda de prueba. Los cambios de ruta remotos requieren revisión manual; los adjuntos requieren activación experimental."});
      new Setting(modal.contentEl).addButton(button=>button.setButtonText("Sincronizar bóveda de prueba").setCta().onClick(()=>{
        modal.close();void this.syncTestVault().then(()=>new Notice(this.observedMoves.length?"Jasync: ciclo ejecutado; quedan cambios de ruta pendientes.":"Jasync: ciclo de prueba completado.",10000)).catch((error:unknown)=>new Notice(`Jasync: sincronización detenida. ${localScanReviewMessage(error)??(error instanceof LocalConflict && error.message==="File changed locally"?"El archivo cambió localmente y requiere revisión. Conserva ambas versiones.":error instanceof Error?error.message:"Error desconocido")}`,12000));
      })).addButton(button=>button.setButtonText("Cancelar").onClick(()=>modal.close()));
      modal.open();
    }});
    this.addCommand({id:"preserve-conflict-experimental",name:"Conservar edición local en conflicto de prueba",callback:()=>{
      const modal=new Modal(this.app);modal.titleEl.setText("Conservar edición local");
      modal.contentEl.createEl("p",{text:"Se guardará una copia de la edición local y se aplicará la versión remota autenticada a la nota original. Después ejecuta de nuevo la sincronización de prueba. Este procedimiento solo admite conflictos de edición Markdown ya detectados."});
      new Setting(modal.contentEl).addButton(button=>button.setButtonText("Conservar y aplicar").setCta().onClick(()=>{
        modal.close();void this.resolveTestConflict().then(path=>{if(!this.alive)return;const result=new Modal(this.app);result.titleEl.setText("Edición local conservada");result.contentEl.createEl("p",{text:`Copia o copias conservadas: ${path}. Revisa su contenido junto con la nota original antes de volver a sincronizar.`});result.open();}).catch((error:unknown)=>new Notice(`Jasync: no se resolvió el conflicto. ${error instanceof Error?error.message:"Error desconocido"}`,12000));
      })).addButton(button=>button.setButtonText("Cancelar").onClick(()=>modal.close()));modal.open();
    }});
    this.addCommand({id:"review-nonportable-experimental",name:"Conservar revisión remota con nombre incompatible",callback:()=>{
      if(this.isSyncRunning || this.probeRunning || !this.layoutReady || !this.alive || !this.keySession.isUnlocked || !this.deviceLink){new Notice("Jasync: la bóveda o la clave no están listas.");return;}
      this.syncRunning=true;
      void preserveNonportableRemote(this.syncOptions()).then(result=>{
        const modal=new Modal(this.app);modal.titleEl.setText("Revisión remota conservada");
        modal.contentEl.createEl("p",{text:`Se conservó una copia autenticada en ${result.copy}. La ruta remota es ${result.path}. La sincronización sigue pendiente y requiere una recuperación adicional.`});modal.open();
      }).catch((error:unknown)=>new Notice(`Jasync: no se preparó la copia. ${error instanceof Error?error.message:"Error desconocido"}`,12000)).finally(()=>{this.syncRunning=false;});
    }});
    this.addCommand({id:"review-initial-experimental",name:"Revisar colisión de descarga inicial",callback:()=>{
      if(this.isSyncRunning || this.probeRunning || !this.layoutReady || !this.alive || !this.keySession.isUnlocked || !this.deviceLink){new Notice("Jasync: la bóveda o la clave no están listas.");return;}
      this.syncRunning=true;
      void (async()=>prepareSnapshotReview(this.syncOptions()))().then(result=>{
        const modal=new Modal(this.app);modal.titleEl.setText("Revisar descarga inicial");
        const description=result.deleted?"El servidor registra esta ruta como borrada; la copia contiene la base anterior autenticada.":"La copia contiene la revisión remota autenticada.";
        const next=result.portable?"Conserva el contenido local en otra ruta, deja libre la ruta indicada y vuelve a sincronizar.":"El nombre remoto puede no ser compatible con este dispositivo. Conserva la copia; la descarga inicial sigue pendiente y requiere una recuperación adicional.";
        modal.contentEl.createEl("p",{text:`${description} Ruta: ${result.path}. Copia: ${result.copy}. El archivo local no se modificó. ${next} La copia permanecerá en la bóveda.`});modal.open();
      }).catch((error:unknown)=>new Notice(`Jasync: no se preparó la revisión. ${error instanceof Error?error.message:"Error desconocido"}`,12000)).finally(()=>{this.syncRunning=false;});
    }});
    this.addCommand({id:"recover-preserved-operation-experimental",name:"Recuperar operación conservada",callback:()=>{
      const modal=new Modal(this.app);modal.titleEl.setText("Recuperar operación conservada");
      modal.contentEl.createEl("p",{text:"Introduce los identificadores del inventario. Si la operación pertenece al dispositivo actual, deja vacío el identificador de dispositivo. Se necesita la clave original de la bóveda. Para un borrado se recupera el contenido anterior, sin borrar archivos."});
      let id="",sourceDevice="";new Setting(modal.contentEl).setName("Identificador de operación").addText(input=>input.onChange(value=>{id=value.trim();}));
      new Setting(modal.contentEl).setName("Dispositivo original (opcional)").addText(input=>input.onChange(value=>{sourceDevice=value.trim();}));
      new Setting(modal.contentEl).addButton(button=>button.setButtonText("Preparar copia").onClick(()=>{
        if(this.isSyncRunning || this.probeRunning || !this.layoutReady || !this.alive || !this.keySession.isUnlocked || !this.deviceLink){new Notice("Jasync: la bóveda o la clave no están listas.");return;}
        this.syncRunning=true;button.setDisabled(true);
        void (async()=>preparePreservedOperation(this.syncOptions(),id,sourceDevice||undefined))().then(copy=>{modal.close();new Notice(`Jasync: copia autenticada en ${copy}.`,15000);})
          .catch((error:unknown)=>new Notice(`Jasync: no se preparó la copia. ${error instanceof Error?error.message:"Error desconocido"}`,12000))
          .finally(()=>{this.syncRunning=false;button.setDisabled(false);});
      })).addButton(button=>button.setButtonText("Cerrar").onClick(()=>modal.close()));modal.open();
    }});
    this.addCommand({id:"list-preserved-operations-experimental",name:"Consultar operaciones conservadas",callback:()=>{
      void this.showPreservedOperations().catch((error:unknown)=>new Notice(`Jasync: no se pudo consultar el inventario. ${error instanceof Error?error.message:"Error desconocido"}`,12000));
    }});
    this.addCommand({id:"review-initial-queued-experimental",name:"Preparar copia de creación inicial en cola",callback:()=>{
      const modal=new Modal(this.app);modal.titleEl.setText("Revisar creación inicial en cola");
      modal.contentEl.createEl("p",{text:"Prepara una copia autenticada de la versión guardada sin conexión. El archivo actual puede contener cambios posteriores y no se modificará. La operación seguirá en cola y la colisión todavía requerirá resolución."});
      let path="";new Setting(modal.contentEl).setName("Ruta original").addText(input=>input.onChange(value=>{path=value.trim();}));
      new Setting(modal.contentEl).addButton(button=>button.setButtonText("Preparar copia").onClick(()=>{
        if(this.isSyncRunning || this.probeRunning || !this.layoutReady || !this.alive || !this.keySession.isUnlocked || !this.deviceLink){new Notice("Jasync: la bóveda o la clave no están listas.");return;}
        this.syncRunning=true;button.setDisabled(true);
        void (async()=>prepareInitialQueuedReview(this.syncOptions(),path))().then(copy=>{modal.close();new Notice(`Jasync: copia de la operación en ${copy}. La cola y el archivo actual se conservaron.`,15000);})
          .catch((error:unknown)=>new Notice(`Jasync: no se preparó la copia. ${error instanceof Error?error.message:"Error desconocido"}`,12000))
          .finally(()=>{this.syncRunning=false;button.setDisabled(false);});
      })).addButton(button=>button.setButtonText("Cerrar").onClick(()=>modal.close()));modal.open();
    }});
    this.addCommand({id:"review-initial-collision-experimental",name:"Preparar versiones de colisión inicial",callback:()=>{
      const modal=new Modal(this.app);modal.titleEl.setText("Revisar colisión inicial");
      modal.contentEl.createEl("p",{text:"Primero prepara y revisa las copias. Conserva el archivo actual en otra ruta y deja libre la ruta original; puede contener ediciones posteriores. Después confirma la resolución: se conservará la creación en cola y se comprobará si puede cancelarse o si ya fue confirmada. Sigue los pasos indicados antes de volver a sincronizar."});
      let path="";new Setting(modal.contentEl).setName("Ruta local original").addText(input=>input.onChange(value=>{path=value.trim();}));
      const result=modal.contentEl.createEl("p"),moveControls=modal.contentEl.createDiv();
      new Setting(modal.contentEl).addButton(button=>button.setButtonText("Preparar copias").onClick(()=>{
        if(this.isSyncRunning || this.probeRunning || !this.layoutReady || !this.alive || !this.keySession.isUnlocked || !this.deviceLink){new Notice("Jasync: la bóveda o la clave no están listas.");return;}
        this.syncRunning=true;button.setDisabled(true);
        void (async()=>prepareInitialCollisionReview(this.syncOptions(),path))().then(review=>{result.setText(`Creación en cola: ${review.queuedCopy}. ${review.deleted?"Base anterior de la ruta borrada":"Revisión remota"}: ${review.remoteCopy}, ruta ${review.remotePath}. Conserva también el archivo actual; no se ha resuelto la colisión.`);})
          .catch((error:unknown)=>{result.setText(`No se completó la revisión. ${error instanceof Error?error.message:"Error desconocido"}`);})
          .finally(()=>{this.syncRunning=false;button.setDisabled(false);});
      })).addButton(button=>button.setButtonText("Confirmar resolución").onClick(()=>{
        if(this.isSyncRunning || this.probeRunning || !this.layoutReady || !this.alive || !this.keySession.isUnlocked || !this.deviceLink){new Notice("Jasync: la bóveda o la clave no están listas.");return;}
        this.syncRunning=true;button.setDisabled(true);moveControls.empty();const originalPath=path,link=this.deviceLink,active=this.keySession.activeFor(link.vaultId);
        void (async()=>resolveInitialCollision(this.syncOptions(),originalPath))().then(({copy,outcome})=>{
          if(!this.alive || this.deviceLink!==link || !active())throw new Error("La sesión cambió; revisa los archivos antes de continuar");
          if(outcome==="cancelled"){result.setText(`Creación cancelada; copia conservada en ${copy}. Vuelve a sincronizar para recuperar la versión remota.`);return;}
          result.setText(`La creación ya estaba confirmada. Conserva ${copy} sin editar y registra su movimiento desde ${originalPath}; después sincroniza para recibir la otra versión. Conserva también cualquier edición posterior en otra ruta.`);
          new Setting(moveControls).addButton(move=>move.setButtonText("Registrar movimiento a la copia").onClick(()=>{
            if(this.isSyncRunning || this.probeRunning || !this.layoutReady || !this.alive || this.deviceLink!==link || !active()){new Notice("Jasync: la bóveda o la sesión ya no están listas.");return;}
            this.syncRunning=true;move.setDisabled(true);
            void (async()=>enqueueExplicitPathChange(this.syncOptions(),{type:"move",from:originalPath,to:copy}))().then(()=>{
              result.setText(`Movimiento a ${copy} registrado. Sincroniza para recibir la otra versión; conserva cualquier edición posterior.`);moveControls.empty();
            }).catch((error:unknown)=>{result.setText(`No se confirmó el registro; el movimiento podría estar en cola. Conserva las copias y revisa las rutas y la cola antes de reintentar. ${error instanceof Error?error.message:"Error desconocido"}`);move.setDisabled(false);})
              .finally(()=>{this.syncRunning=false;});
          }));
        })
          .catch((error:unknown)=>{result.setText(`No se confirmó el resultado; conserva los archivos y revisa la cola antes de reintentar. ${error instanceof Error?error.message:"Error desconocido"}`);})
          .finally(()=>{this.syncRunning=false;button.setDisabled(false);});
      })).addButton(button=>button.setButtonText("Cerrar").onClick(()=>modal.close()));modal.open();
    }});
    this.addCommand({id:"review-attachment-experimental",name:"Preparar adjunto remoto para revisión",callback:()=>{
      if(!this.attachmentsEnabled){new Notice("Jasync: activa primero los adjuntos experimentales.");return;}
      if(this.isSyncRunning || this.probeRunning || !this.layoutReady || !this.alive || !this.keySession.isUnlocked || !this.deviceLink){new Notice("Jasync: la bóveda o la clave no están listas.");return;}
      const link=this.deviceLink;this.syncRunning=true;
      void (async()=>{
        const options=this.syncOptions(),suffix=options.deviceId.replace(/-/g,"");
        const incoming=await DownloadJournal.load(options.storage(`in-${suffix}`));
        const revision=incoming.snapshot().inflight;
        const outgoing=await OperationJournal.load(options.storage(`out-${suffix}`));
        if(revision && (await outgoing.pending()).some(op=>op.fileId===revision.file_id)){
          const review=await previewQueuedAttachmentForReview(options);
          if(!review)throw new Error("Este conflicto requiere otra revisión");
          return {kind:"queued" as const,review,link,active:options.isActive};
        }
        return {kind:"remote" as const,review:await copyRemoteAttachmentForReview(options),link,active:options.isActive};
      })().then(result=>{
        if(this.deviceLink!==result.link || !result.active())throw new Error("La sesión cambió; prepara de nuevo la revisión");
        const modal=new Modal(this.app);modal.titleEl.setText("Revisar adjunto remoto");
        if(result.kind==="queued"){
          const review=result.review;
          modal.contentEl.createEl("p",{text:`Se prepararon ${review.queuedCopy} (edición en cola) y ${review.copy} (versión remota). El archivo ${review.path} y la cola siguen intactos. Conserva también cualquier edición posterior y compara las tres versiones.`});
          modal.contentEl.createEl("p",{text:"Si confirmas, Jasync conservará la operación cifrada y retirará esa edición de la cola sin enviarla; la revisión remota seguirá pendiente. Después podrás reemplazar manualmente el archivo original con la copia remota y volver a sincronizar."});
          const status=modal.contentEl.createEl("p");
          new Setting(modal.contentEl).addButton(button=>button.setButtonText("Conservar y retirar de la cola").onClick(()=>{
            if(this.isSyncRunning || this.probeRunning || !this.layoutReady || !this.alive || this.deviceLink!==result.link || !result.active()){status.setText("La sesión ya no está lista; prepara de nuevo la revisión.");return;}
            this.syncRunning=true;button.setDisabled(true);
            void (async()=>prepareQueuedAttachmentForReview(this.syncOptions(),review))().then(()=>{
              status.setText("Operación conservada y retirada de la cola. Conserva las copias, coloca la versión remota en la ruta original y vuelve a sincronizar.");
            }).catch((error:unknown)=>{status.setText(`No se confirmó el resultado; conserva las copias y revisa la cola antes de reintentar. ${error instanceof Error?error.message:"Error desconocido"}`);button.setDisabled(false);}).finally(()=>{this.syncRunning=false;});
          }));
        }else{
          const review=result.review;
          modal.contentEl.createEl("p",{text:`Se creó ${review.copy} sin modificar ${review.path}. Conserva la versión local y compara ambas. Para una actualización remota, puedes reemplazar manualmente ${review.path} con la copia; para una colisión inicial, conserva el archivo local en otra ruta y deja libre ${review.path}. Después vuelve a sincronizar. La copia remota queda en la bóveda.`});
        }
        modal.open();
      }).catch((error:unknown)=>new Notice(`Jasync: no se preparó la revisión. ${error instanceof Error?error.message:"Error desconocido"}`,12000)).finally(()=>{this.syncRunning=false;});
    }});
    this.addCommand({id:"record-path-change-experimental",name:"Registrar movimiento o borrado de prueba",callback:()=>{
      const modal=new Modal(this.app);modal.titleEl.setText("Registrar cambio de ruta");
      modal.contentEl.createEl("p",{text:"Indica un archivo o carpeta que ya moviste o borraste. Los movimientos solo se aceptan si los archivos sincronizados conservan su contenido; el borrado debe ser una decisión expresa. Los demás dispositivos deberán revisar cada archivo. Las carpetas vacías aún no se sincronizan."});
      let oldPath="",newPath="";
      new Setting(modal.contentEl).setName("Ruta original").addText(text=>text.onChange(value=>{oldPath=value.trim();}));
      new Setting(modal.contentEl).setName("Ruta nueva para movimiento").addText(text=>text.onChange(value=>{newPath=value.trim();}));
      const record=(change:ExplicitPathChange|{type:"folder-move";from:string;to:string}|{type:"folder-delete";path:string})=>{
        if(this.isSyncRunning || this.probeRunning || !this.layoutReady || !this.alive || !this.keySession.isUnlocked || !this.deviceLink){new Notice("Jasync: la bóveda o la clave no están listas.");return;}
        this.syncRunning=true;modal.close();
        void (async()=>enqueueExplicitPathChange(this.syncOptions(),change))().then(()=>new Notice("Jasync: cambio cifrado en cola. Ejecuta la sincronización de prueba.",10000))
          .catch((error:unknown)=>new Notice(`Jasync: no se confirmó el cambio; podría estar en cola. Revisa el estado antes de reintentar. ${error instanceof Error?error.message:"Error desconocido"}`,12000)).finally(()=>{this.syncRunning=false;});
      };
      new Setting(modal.contentEl).addButton(button=>button.setButtonText("Registrar movimiento").onClick(()=>record({type:"move",from:oldPath,to:newPath})))
        .addButton(button=>button.setButtonText("Registrar movimiento de carpeta").onClick(()=>record({type:"folder-move",from:oldPath,to:newPath})))
        .addButton(button=>button.setButtonText("Confirmar borrado").onClick(()=>record({type:"delete",path:oldPath})))
        .addButton(button=>button.setButtonText("Confirmar borrado de carpeta").onClick(()=>record({type:"folder-delete",path:oldPath})))
        .addButton(button=>button.setButtonText("Cancelar").onClick(()=>modal.close()));modal.open();
    }});
    this.addCommand({id:"review-path-change-experimental",name:"Revisar movimiento o borrado remoto",callback:()=>{
      if(this.isSyncRunning || this.probeRunning || !this.layoutReady || !this.alive || !this.keySession.isUnlocked || !this.deviceLink){new Notice("Jasync: la bóveda o la clave no están listas.");return;}
      this.syncRunning=true;
      void (async()=>preparePathReview(this.syncOptions()))().then(result=>{
        const modal=new Modal(this.app);modal.titleEl.setText("Revisar cambio remoto");
        const message=result.type==="move"?`El otro dispositivo movió ${result.from} a ${result.path}. Se preparó ${result.copy} con el contenido autenticado. Conserva la copia y cualquier cambio local. Para aceptar, deja libre la ruta original y duplica el archivo de la copia en la ruta nueva. Si ya existe un archivo en esa ruta, conserva ambos y revisa su contenido antes de continuar; no lo sobrescribas.`:result.type==="restore"?`El otro dispositivo restauró ${result.path}. Se preparó ${result.copy} con el contenido autenticado. Conserva la copia y cualquier archivo local. Para aceptar, duplica el archivo de la copia en la ruta restaurada. Si ya existe un archivo en esa ruta, conserva ambos y revisa su contenido antes de continuar; no lo sobrescribas.`:`El otro dispositivo borró ${result.path}. Conserva cualquier cambio local en otra ruta; para aceptar, deja libre la ruta original.`;
        const queued=result.queued?` La operación local (${result.queuedKind}) se conservó en ${result.queuedCopy}; no se aplicó al servidor. Revisa también cualquier cambio posterior en el archivo local.`:"";
        modal.contentEl.createEl("p",{text:message+queued+" Después vuelve a sincronizar."});modal.open();
      }).catch((error:unknown)=>new Notice(`Jasync: no se preparó la revisión. ${error instanceof Error?error.message:"Error desconocido"}`,12000)).finally(()=>{this.syncRunning=false;});
    }});
    this.addCommand({id:"restore-deleted-experimental",name:"Restaurar archivo borrado de prueba",callback:()=>{
      const modal=new Modal(this.app);modal.titleEl.setText("Restaurar archivo borrado");
      modal.contentEl.createEl("p",{text:"Indica la ruta borrada y el cursor de una revisión anterior. Prepara primero una copia, duplica su contenido en la ruta original y confirma la restauración; conserva la copia y no reemplaces archivos existentes."});
      let path="",cursor="";
      new Setting(modal.contentEl).setName("Ruta original").addText(text=>text.onChange(value=>{path=value.trim();}));
      new Setting(modal.contentEl).setName("Cursor histórico").addText(text=>text.onChange(value=>{cursor=value.trim();}));
      const run=(enqueue:boolean)=>{
        if(this.isSyncRunning || this.probeRunning || !this.layoutReady || !this.alive || !this.keySession.isUnlocked || !this.deviceLink){new Notice("Jasync: la bóveda o la clave no están listas.");return;}
        this.syncRunning=true;
        void (async()=>enqueue?enqueueDeletedRestore(this.syncOptions(),path,cursor).then(()=>"Restauración en cola; vuelve a sincronizar."):prepareDeletedRestore(this.syncOptions(),path,cursor).then(copy=>`Copia preparada en ${copy}; consérvala y duplica su contenido en la ruta original.`))()
          .then(message=>new Notice(`Jasync: ${message}`,12000)).catch((error:unknown)=>new Notice(`Jasync: no se completó la restauración. ${error instanceof Error?error.message:"Error desconocido"}`,12000)).finally(()=>{this.syncRunning=false;});
      };
      new Setting(modal.contentEl).addButton(button=>button.setButtonText("Preparar copia").onClick(()=>run(false)))
        .addButton(button=>button.setButtonText("Confirmar restauración").onClick(()=>run(true)))
        .addButton(button=>button.setButtonText("Cerrar").onClick(()=>modal.close()));modal.open();
    }});
    this.addCommand({id:"history-attachment-experimental",name:"Preparar versión anterior de un adjunto",callback:()=>{
      const modal=new Modal(this.app);modal.titleEl.setText("Historial de adjunto");
      modal.contentEl.createEl("p",{text:"Consulta el historial y prepara una copia autenticada de la revisión elegida. El archivo actual no se modifica; conserva tus cambios y decide manualmente cómo usar la copia."});
      let path="",cursor="";
      new Setting(modal.contentEl).setName("Ruta del adjunto").addText(input=>input.onChange(value=>{path=value.trim();}));
      const result=modal.contentEl.createEl("p");
      new Setting(modal.contentEl).addButton(button=>button.setButtonText("Consultar historial").onClick(()=>{
        button.setDisabled(true);void this.testHistory(path).then(ids=>{result.setText(ids.length?`Revisiones, de la más reciente a la más antigua: ${ids.join(", ")}`:"No hay revisiones.");}).catch(()=>result.setText("No se pudo consultar el historial; comprueba la ruta, conexión y clave.")).finally(()=>button.setDisabled(false));
      }));
      new Setting(modal.contentEl).setName("Número de revisión").addText(input=>input.onChange(value=>{cursor=value.trim();}));
      new Setting(modal.contentEl).addButton(button=>button.setButtonText("Preparar copia").onClick(()=>{
        if(this.isSyncRunning || this.probeRunning || !this.layoutReady || !this.alive || !this.keySession.isUnlocked || !this.deviceLink || !this.attachmentsEnabled){new Notice("Jasync: la bóveda, los adjuntos o la clave no están listos.");return;}
        this.syncRunning=true;button.setDisabled(true);
        void (async()=>prepareHistoricalAttachment(this.syncOptions(),path,cursor))().then(copy=>{result.setText(`Copia preparada en ${copy}. El archivo actual no se modificó.`);}).catch((error:unknown)=>{result.setText(`No se preparó la copia. ${error instanceof Error?error.message:"Error desconocido"}`);}).finally(()=>{this.syncRunning=false;button.setDisabled(false);});
      })).addButton(button=>button.setButtonText("Cerrar").onClick(()=>modal.close()));modal.open();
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
          () => new Notice("Jasync: Web Crypto disponible para la prueba sintética. Esta comprobación no valida toda la sincronización."),
          (error: unknown) => new Notice(`Jasync: prueba fallida: ${error instanceof Error ? error.message : "error desconocido"}`)
        );
      }
    });
    this.addCommand({
      id: "check-journal",
      name: "Comprobar diario experimental",
      callback: () => {void this.showSyncStatus().catch(()=>this.showStatusReadError());}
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

  async linkDevice(server:string,code:string,allowLoopback:boolean,expectedVaultId:string):Promise<void> {
    if(!this.settingsReady || this.settingsFault)throw new Error("La configuración requiere revisión");
    if(!this.linker)throw new Error("Plugin is unavailable");
    await this.linker.link(server,code,allowLoopback,expectedVaultId);
    this.lockedGuard=null;this.lastSyncAt=null;this.syncTimeFault=false;
    this.renderStatus();
  }

  pendingPairing():RetryPairingView|null{if(!this.linker)throw new Error("Plugin is unavailable");return this.linker.pendingLink();}
  async recoverPendingPairing(expected:RetryPairingView):Promise<boolean>{
    if(!this.settingsReady || this.settingsFault)throw new Error("La configuración requiere revisión");
    if(!this.linker)throw new Error("Plugin is unavailable");
    const link=await this.linker.recoverPending(expected);if(link){this.lockedGuard=null;this.lastSyncAt=null;this.syncTimeFault=false;this.renderStatus();}return link!==null;
  }
  async cancelPendingPairing(expected:RetryPairingView):Promise<void>{
    if(!this.linker)throw new Error("Plugin is unavailable");
    await this.linker.cancelPending(expected);
  }

  get settingsReviewRequired():boolean{return this.settingsFault;}
  /** The caller presents the loaded settings and requires explicit review.
   * This never touches the separate pending pairing or its credentials. */
  async confirmSettingsReview():Promise<void>{
    const task=this.settingsWrites.then(async()=>{
      if(!this.settingsReady || !this.settingsFault || this.linkCorrupt || !this.alive)throw new Error("Settings review unavailable");
      const saved:unknown=await this.loadData(),link=this.deviceLink;
      if(link){
        if(!saved || typeof saved!=="object" || Array.isArray(saved))throw new Error("Settings changed during review");
        const record=saved as Record<string,unknown>,actual=record.deviceLink;
        if(record.version!==1 || !validLink(actual) || actual.serverUrl!==link.serverUrl || actual.vaultId!==link.vaultId || actual.deviceId!==link.deviceId || actual.secretId!==link.secretId || (record.autoSync??false)!==this.autoSync || (record.attachmentsEnabled??false)!==this.attachmentsEnabled)throw new Error("Settings changed during review");
      }else if(saved!==null && saved!==undefined)throw new Error("Settings changed during review");
      const guard=new LockedPathGuard(new ObsidianJournalStorage(this.app.vault.adapter,`${this.app.vault.configDir}/plugins/jasync`,"settings-guard"));
      const marker=await guard.snapshot();
      if(marker.dirty)await guard.acknowledge(marker.generation,()=>{if(!this.alive)throw new Error("Plugin unloaded during review");});
      if(!this.alive)throw new Error("Plugin unloaded during review");
      this.settingsGuard=guard;this.settingsFault=false;this.autoPaused=true;this.statusMessage="Revisión confirmada; sincronización pausada";this.renderStatus();
    });
    this.settingsWrites=task.then(()=>undefined,()=>undefined);return task;
  }

  recoveryTransport():Transport {
    const link=this.deviceLink;if(!link)throw new Error("Device not linked");
    const token=this.app.secretStorage.getSecret(link.secretId);if(!token)throw new Error("Device credential unavailable");
    return new Transport(link.serverUrl,link.vaultId,token,strictRequester,link.serverUrl.startsWith("http://"),link.deviceId);
  }

  async syntheticProbe():Promise<string> {
    if(!this.settingsReady || this.settingsFault)throw new Error("La configuración requiere revisión");
    if(this.probeRunning || this.isSyncRunning)throw new Error("Synthetic test already running");
    if(!this.deviceLink)throw new Error("Device not linked");
    this.probeRunning=true;
    try {return await runSyntheticProbe(this.app.vault,this.deviceLink,this.keySession,this.recoveryTransport());}
    finally {this.probeRunning=false;}
  }

  async syncTestVault():Promise<void>{
    if(!this.settingsReady || this.settingsFault)throw new Error("La configuración requiere revisión y recarga");
    if(this.isSyncRunning || this.probeRunning)throw new Error("Ya hay una prueba en curso");
    if(!this.layoutReady || !this.alive)throw new Error("La bóveda aún no está lista");
    if(!this.keySession.isUnlocked || !this.deviceLink)throw new Error("Vincula el dispositivo y desbloquea la clave primero");
    const link=this.deviceLink,sessionActive=this.keySession.activeFor(link.vaultId),previousReview=this.syncReviewRequired;
    let markerStarted=false;
    this.localScanReview=null;this.syncRunning=true;this.statusMessage="Sincronizando";this.renderStatus();
    try{
      if(!this.syncReviewGuard)throw new Error("Sync review guard unavailable");
      await this.syncReviewGuard.observe();markerStarted=true;this.syncReviewRequired=true;
      if(!this.alive || !sessionActive() || this.deviceLink!==link || this.settingsFault)throw new Error("Sync session closed");
      await this.lockedWrites;await this.loadObservedPaths();await this.observedWrites;
      if(this.observedFault)throw new Error("El diario de rutas requiere recuperación");
      await syncWithConflictCopies(this.syncOptions(),copies=>{new Notice(`Jasync: conflicto conservado en ${copies}. Revisa las versiones.`,20000);});
      if(this.settingsFault)throw new Error("La configuración requiere revisión y recarga");
      if(this.syncReviewRequired){
        const guard=this.syncReviewGuard;if(!guard)throw new Error("Sync review guard unavailable");
        const marker=await guard.snapshot();
        const check=()=>{if(!this.alive || !sessionActive() || this.deviceLink!==link || this.settingsFault)throw new Error("Sync session closed");};
        check();if(!marker.dirty)throw new Error("Sync review marker unavailable");
        await guard.acknowledge(marker.generation,check);check();this.syncReviewRequired=false;
      }
      this.autoPaused=this.observedBlocked;const finishedAt=new Date();
      try{
        const storage=new ObsidianJournalStorage(this.app.vault.adapter,`${this.app.vault.configDir}/plugins/jasync`,`last-sync-${link.deviceId.replace(/-/g,"")}`);
        await recordSyncTime(storage,link.vaultId,link.deviceId,finishedAt.getTime());
        if(!sessionActive() || this.deviceLink!==link)throw new Error("Sync session closed");
        this.syncTimeFault=false;
      }catch{
        if(!sessionActive() || this.deviceLink!==link)throw new Error("Sync session closed");
        if(!this.syncTimeFault)new Notice("Jasync: el ciclo terminó, pero no se pudo guardar su hora. Revisa el almacenamiento local.",12000);
        this.syncTimeFault=true;
      }
      if(!sessionActive() || this.deviceLink!==link)throw new Error("Sync session closed");
      this.lastSyncAt=finishedAt;
      const emptyFolders=this.unsynchronizedEmptyFolders();
      this.statusMessage=this.observedMoves.length?"Cambios de ruta pendientes":emptyFolders?`${emptyFolders} carpeta(s) vacía(s) sin sincronizar`:"Ciclo de prueba completado";
    }catch(error){
      const current=sessionActive() && this.deviceLink===link,localError=error instanceof OfflineStagingError?error.localError:error;
      this.localScanReview=localError instanceof LocalScanReviewError && current?{error:localError,active:()=>this.alive && this.deviceLink===link && sessionActive()}:null;
      this.statusMessage=syncFailureStatus(error);
      if(!current && markerStarted){this.autoPaused=true;this.stopNotifications();}
      if(current && retryableSyncError(error) && markerStarted && !previousReview){
        try{
          const guard=this.syncReviewGuard!;const marker=await guard.snapshot();
          const check=()=>{if(!this.alive || !sessionActive() || this.deviceLink!==link || this.settingsFault)throw new Error("Sync session closed");};
          check();if(!marker.dirty)throw new Error("Sync review marker unavailable");
          await guard.acknowledge(marker.generation,check);check();this.syncReviewRequired=false;
        }catch(markerError){
          this.autoPaused=true;this.syncReviewRequired=true;this.stopNotifications();this.statusMessage="Revisión del almacenamiento requerida";
          new Notice("Jasync: no se pudo confirmar el estado del ciclo. Conserva los archivos y revisa el almacenamiento.",15000);
          throw new SyncCheckpointError(error,markerError);
        }
      }
      if(current && !retryableSyncError(error)){
        this.autoPaused=true;this.syncReviewRequired=true;this.stopNotifications();
        try{if(!this.syncReviewGuard)throw new Error("Sync review guard unavailable");if(!markerStarted)await this.syncReviewGuard.observe();}
        catch{new Notice("Jasync: no se pudo guardar la pausa de revisión. Conserva los archivos y revisa el almacenamiento antes de reiniciar.",15000);}
      }
      if(error instanceof AttachmentReviewPrepared && current)new Notice(`Jasync: copia remota ${error.copy} preparada.${error.queuedCopy?` Copia en cola: ${error.queuedCopy}. La edición sigue en cola; usa «Preparar adjunto remoto para revisión».`:""} Compara con ${error.path}; la sincronización permanece detenida.`,20000);
      throw error;
    }
    finally{this.syncRunning=false;this.renderStatus();}
  }

  private syncOptions():SyncEngineOptions{
    const link=this.deviceLink;if(!link)throw new Error("Device not linked");
    const observedGeneration=this.observedGeneration,sessionActive=this.keySession.activeFor(link.vaultId);
    const vault=new ObsidianMarkdownVault(this.app.vault),directory=`${this.app.vault.configDir}/plugins/jasync`;
    const source={list:()=>vault.listBinary(),readBinary:(path:string)=>vault.readBinary(path),sizeHint:(path:string)=>vault.binarySizeHint(path)};
    const binary=this.attachmentsEnabled?{source,vault:new GuardedBinaryVault(source,vault),reviewOnly:true}:undefined;
    // A newly captured event can still be waiting for its asynchronous journal
    // write. Protect every observed path, not only events already deferred.
    const deferredPaths=this.observedMoves.map(move=>"from" in move?{from:move.from,to:move.to,folder:move.type==="folder-move"}:{from:move.path,folder:move.type==="folder-delete"});
    if(!this.settingsReady || this.settingsFault)throw new Error("La configuración requiere revisión y recarga");
    return {vaultId:link.vaultId,deviceId:link.deviceId,configDir:this.app.vault.configDir,source:vault,vault,binary,deferredPaths,storage:prefix=>new ObsidianJournalStorage(this.app.vault.adapter,directory,prefix),transport:this.recoveryTransport(),deviceKey:(id,purpose)=>this.keySession.deviceKey(id,purpose),isActive:()=>this.alive && this.settingsReady && !this.settingsFault && sessionActive() && observedGeneration===this.observedGeneration,approveNew:true};
  }

  async resolveTestConflict():Promise<string>{
    if(this.isSyncRunning || this.probeRunning)throw new Error("Ya hay una prueba en curso");
    if(!this.layoutReady || !this.alive || !this.keySession.isUnlocked || !this.deviceLink)throw new Error("La bóveda o la clave no están listas");
    this.syncRunning=true;try{return await preserveLocalConflict(this.syncOptions());}finally{this.syncRunning=false;}
  }

  async testHistory(path:string):Promise<string[]>{
    if(this.isSyncRunning || this.probeRunning || !this.layoutReady || !this.alive || !this.keySession.isUnlocked || !this.deviceLink)throw new Error("Sync session unavailable");
    this.syncRunning=true;try{return await listNoteHistory(this.syncOptions(),path);}finally{this.syncRunning=false;}
  }

  async restoreTestNote(path:string,revision:string):Promise<string>{
    if(this.isSyncRunning || this.probeRunning || !this.layoutReady || !this.alive || !this.keySession.isUnlocked || !this.deviceLink)throw new Error("Sync session unavailable");
    this.syncRunning=true;try{return await restoreLocalMarkdown(this.syncOptions(),path,revision);}finally{this.syncRunning=false;}
  }

  get isSyncRunning():boolean{return this.syncRunning || this.lockedReviewInProgress || this.observedSaving>0 || this.lockedSaving>0 || this.observedLoad!==null || this.observedFault;}

  lockKeySession():void{
    if(this.isSyncRunning || this.probeRunning)throw new Error("Hay una operación o cambios de ruta pendientes de revisión");
    this.stopNotifications();this.observedWorker=null;this.observedMoves=[];this.localScanReview=null;this.keySession.lock();this.renderStatus();
  }

  renderStatus():void{
    if(!this.statusItem)return;
    const status=this.settingsFault?"Configuración requiere revisión":!this.deviceLink?"Sin vincular":!this.keySession.isUnlocked?"Clave bloqueada":this.syncRunning?"Sincronizando":this.autoPaused?`Pausado: ${this.statusMessage}`:this.statusMessage;
    this.statusItem.setText(`Jasync: ${status}`);
  }

  private unsynchronizedEmptyFolders():number{
    return this.app.vault.getAllLoadedFiles().filter(file=>file instanceof TFolder && file.path!=="/" && file.path!=="" && file.children.length===0 && !excludedPath(file.path,this.app.vault.configDir)).length;
  }

  private showStatusReadError():void{
    if(!this.alive)return;
    const modal=new Modal(this.app);modal.titleEl.setText("Estado de Jasync");
    modal.contentEl.createEl("p",{text:"No se pudo leer el estado local. No se han descartado cambios. Conserva los archivos y revisa el almacenamiento antes de reintentar."});modal.open();
  }

  private async showSyncStatus():Promise<void>{
    const link=this.deviceLink;
    if(!link){new Notice("Jasync: dispositivo sin vincular.");return;}
    if(this.syncRunning){new Notice("Jasync: sincronización en curso.");return;}
    const check=()=>{if(!this.alive || this.deviceLink!==link)throw new Error("Device changed during status check");};
    const directory=`${this.app.vault.configDir}/plugins/jasync`,prefix=`out-${link.deviceId.replace(/-/g,"")}`;
    const queue=await OperationJournal.load(new ObsidianJournalStorage(this.app.vault.adapter,directory,prefix));check();
    const pending=await queue.pendingCount(),cancellation=await queue.cancellation();check();
    const suffix=link.deviceId.replace(/-/g,"");
    const incoming=await DownloadJournal.load(new ObsidianJournalStorage(this.app.vault.adapter,directory,`in-${suffix}`));check();
    const staged=incoming.snapshot().inflight!==null;
    const snapshot=await new ObsidianJournalStorage(this.app.vault.adapter,directory,`snap-${suffix}`).read();check();
    const initialPending=snapshotPending(snapshot);
    const unsupported=this.app.vault.getFiles().filter(file=>!excludedPath(file.path,this.app.vault.configDir) && !file.path.toLowerCase().endsWith(".md")).length;
    const emptyFolders=this.unsynchronizedEmptyFolders();
    let when=this.lastSyncAt?.toLocaleString()??"sin registro";
    if(!this.lastSyncAt){
      try{const recorded=await readSyncTime(new ObsidianJournalStorage(this.app.vault.adapter,directory,`last-sync-${link.deviceId.replace(/-/g,"")}`),link.vaultId,link.deviceId);check();if(recorded!==null)when=`${new Date(recorded).toLocaleString()} (último registro)`;}
      catch{check();when="registro de hora no disponible";this.syncTimeFault=true;}
    }
    if(this.syncTimeFault)when+="; revisar almacenamiento de hora";
    const attachmentStatus=this.attachmentsEnabled?`${unsupported} adjunto(s) detectado(s); los reemplazos remotos requieren revisión.`:`${unsupported} archivo(s) no Markdown no se sincronizan.`;
    const recoveryStatus=[cancellation?"Cancelación requiere recuperación.":"",staged?"Revisión remota preparada pendiente.":"",initialPending?"Descarga inicial pendiente.":"",this.observedMoves.length?`${this.observedMoves.length} cambio(s) de ruta pendiente(s).`:"",this.lockedReviewRequired?"Cambios de ruta requieren revisión.":"",this.observedFault?"Diario de rutas requiere recuperación.":""].filter(Boolean).join(" ");
    const automaticStatus=!this.autoSync?"Automática desactivada.":
      this.autoPaused?`Automática pausada: ${this.statusMessage}.`:
      this.settingsFault?"Automática detenida: la configuración requiere revisión.":
      !this.settingsReady?"Automática en espera: la configuración aún no está lista.":
      this.observedFault?"Automática detenida: el diario de rutas requiere recuperación.":
      this.lockedReviewRequired?"Automática detenida: los cambios de ruta requieren revisión.":
      this.observedBlocked?"Automática detenida: un cambio de ruta requiere revisión.":
      !this.keySession.isUnlocked?"Automática en espera: clave bloqueada.":
      !this.layoutReady?"Automática en espera: la bóveda aún no está lista.":
      document.visibilityState!=="visible"?"Automática en espera: Obsidian no está en primer plano.":
      navigator.onLine===false?"Automática: sin conexión detectada; los cambios pueden quedar en cola y se reintentará.":
      "Automática activada; funciona mientras la aplicación está disponible y la clave desbloqueada.";
    check();const modal=new Modal(this.app);modal.titleEl.setText("Estado de Jasync");
    modal.contentEl.createEl("p",{text:`${pending} operación(es) en cola; puede haber cambios aún no explorados. ${recoveryStatus} ${attachmentStatus} ${emptyFolders} carpeta(s) vacía(s) no se sincronizan. Último ciclo: ${when}. ${this.keySession.isUnlocked?"Clave desbloqueada.":"Clave bloqueada."} ${automaticStatus}`});modal.open();
  }

  private async showDeviceCapabilities():Promise<void>{
    const link=this.deviceLink?{...this.deviceLink}:null;if(!link || !this.alive)throw new Error("Device unavailable");
    const devices=await this.recoveryTransport().deviceCapabilityInventory();
    const current=this.deviceLink;
    if(!this.alive || !current || current.vaultId!==link.vaultId || current.deviceId!==link.deviceId || current.serverUrl!==link.serverUrl || current.secretId!==link.secretId)throw new Error("Device changed during request");
    const modal=new Modal(this.app);modal.titleEl.setText("Compatibilidad de carpetas");
    modal.contentEl.createEl("p",{text:"Declaraciones de los dispositivos activos al consultar. Pueden cambiar y no demuestran qué versión está instalada. Las carpetas aún no se sincronizan; esta consulta no las activa."});
    for(const item of devices){
      const state=item.folderV4===null?"sin declaración":item.folderV4?"declaró soporte":"declaró que aún no admite carpetas";
      modal.contentEl.createEl("p",{text:`${item.deviceId}${item.deviceId===link.deviceId?" (este dispositivo)":""}: ${state}.`});
    }
    modal.open();
  }

  private async showPreservedOperations():Promise<void>{
    if(this.isSyncRunning || this.probeRunning || !this.layoutReady || !this.alive || !this.keySession.isUnlocked || !this.deviceLink)throw new Error("La bóveda o la clave no están listas");
    this.syncRunning=true;
    try{
      const options=this.syncOptions(),directory=`${this.app.vault.configDir}/plugins/jasync`;
      const items=await listPreservedOperations(null,directory,this.app.vault.adapter,options.isActive);
      if(!options.isActive())throw new Error("Sync session closed");
      const modal=new Modal(this.app);modal.titleEl.setText("Operaciones conservadas");
      modal.contentEl.createEl("p",{text:"Inventario local por nombre de archivo. Los contenidos se autentican al preparar una copia; una ranura puede indicar una escritura interrumpida. No se eliminan automáticamente."});
      if(!items.length)modal.contentEl.createEl("p",{text:"No se encontraron operaciones conservadas."});
      for(const item of items)modal.contentEl.createEl("p",{text:`Dispositivo ${item.deviceId} — operación ${item.operationId} — ${item.slots} ranura(s)`});
      modal.open();
    }finally{this.syncRunning=false;}
  }

  async setAutoSync(enabled:boolean):Promise<void>{
    return this.updateSettings(async()=>{
      const link=this.deviceLink;if(!link)throw new Error("Device not linked");
      await this.persistSettings(link,enabled,this.attachmentsEnabled);
      this.autoSync=enabled;this.autoPaused=this.syncReviewRequired;
      if(!enabled)this.stopNotifications();
      if(!enabled && this.autoTimer!==null){window.clearTimeout(this.autoTimer);this.autoTimer=null;this.autoTimerGeneration++;}
      if(enabled)this.scheduleAutoSync();
    });
  }

  stopNotifications():void{const current=this.notifications;this.notifications=null;current?.stop();}

  private ensureNotifications():void{
    if(this.notifications || !this.alive || !this.layoutReady || !this.autoSync || this.autoPaused || !this.keySession.isUnlocked || document.visibilityState!=="visible" || navigator.onLine===false)return;
    let transport:Transport;try{transport=this.recoveryTransport();}catch{return;}
    const notifier=new LiveNotifications(transport,url=>new WebSocket(url),()=>this.scheduleAutoSync(0),()=>{
      if(this.notifications!==notifier)return;
      this.notifications=null;this.autoPaused=true;this.statusMessage="Credencial requiere revisión";this.renderStatus();
      new Notice("Jasync: la credencial ya no permite recibir notificaciones. Revisa la vinculación.",12000);
    });
    this.notifications=notifier;notifier.start();
  }

  async setAttachmentsEnabled(enabled:boolean):Promise<void>{
    return this.updateSettings(async()=>{
      const link=this.deviceLink;if(!link || this.isSyncRunning || this.probeRunning)throw new Error("Sync session unavailable");
      await this.persistSettings(link,this.autoSync,enabled);
      this.attachmentsEnabled=enabled;if(enabled)this.scheduleAutoSync();
    });
  }

  private observedStorageFailure():void{
    if(!this.observedFault)new Notice("Jasync: no se pudo guardar o recuperar el diario de rutas. Conserva los archivos, revisa el almacenamiento y reinicia Obsidian antes de revisar los cambios de ruta.",15000);
    this.observedFault=true;this.observedBlocked=true;this.autoPaused=true;this.statusMessage="Diario de rutas requiere revisión";this.stopNotifications();this.renderStatus();
  }

  private getLockedPathGuard():LockedPathGuard{
    if(this.lockedGuard)return this.lockedGuard;
    const link=this.deviceLink;if(!link)throw new Error("Device not linked");
    const directory=`${this.app.vault.configDir}/plugins/jasync`,suffix=link.deviceId.replace(/-/g,"");
    this.lockedGuard=new LockedPathGuard(new ObsidianJournalStorage(this.app.vault.adapter,directory,`locked-${suffix}`));
    return this.lockedGuard;
  }

  private captureLockedPath():void{
    this.observedGeneration++;this.lockedSaving++;this.lockedReviewRequired=true;
    const task=this.lockedWrites.then(()=>this.getLockedPathGuard().observe());
    this.lockedWrites=task.catch(error=>{this.observedStorageFailure();throw error;}).finally(()=>{this.lockedSaving--;});
    void this.lockedWrites.catch(()=>undefined);
  }

  private async acknowledgeLockedPathReview(guard:LockedPathGuard,markerGeneration:number,observedGeneration:number):Promise<void>{
    if(this.isSyncRunning || this.probeRunning)throw new Error("Ya hay una operación en curso");
    const link=this.deviceLink;if(!link)throw new Error("Device unavailable");
    const sessionActive=this.keySession.activeFor(link.vaultId);
    const check=()=>{if(!this.alive || !sessionActive() || this.deviceLink!==link || observedGeneration!==this.observedGeneration)throw new Error("Hubo más cambios durante la revisión");};
    this.lockedReviewInProgress=true;
    try{
      await this.lockedWrites;await this.observedWrites;
      check();await guard.acknowledge(markerGeneration,check);
      if(observedGeneration!==this.observedGeneration){await this.lockedWrites;throw new Error("Hubo más cambios durante la revisión");}
      this.lockedReviewRequired=false;this.scheduleObservedMoves();
    }finally{this.lockedReviewInProgress=false;}
  }

  private loadObservedPaths():Promise<void>{
    if(this.observedWorker)return Promise.resolve();
    if(this.observedLoad)return this.observedLoad;
    const task=(async()=>{
      const link=this.deviceLink;if(!link || !this.keySession.isUnlocked || !this.alive)throw new Error("Observed path session unavailable");
      const sessionActive=this.keySession.activeFor(link.vaultId);
      await this.lockedWrites;
      const locked=await this.getLockedPathGuard().snapshot();
      if(locked.dirty){this.lockedReviewRequired=true;this.autoPaused=true;this.statusMessage="Cambios de ruta requieren revisión";this.renderStatus();}
      const key=await this.keySession.deviceKey(link.deviceId,"intent");
      if(!this.alive || !sessionActive() || this.deviceLink!==link)throw new Error("Observed path session closed");
      const directory=`${this.app.vault.configDir}/plugins/jasync`,suffix=link.deviceId.replace(/-/g,"");
      const raw=new ObsidianJournalStorage(this.app.vault.adapter,directory,`observed-${suffix}`);
      const check=()=>{if(!this.alive || !sessionActive() || this.deviceLink!==link)throw new Error("Observed path session closed");};
      const storage={read:async()=>{check();const value=await raw.read();check();return value;},replace:async(value:string)=>{check();await raw.replace(value);check();}};
      const journal=new ObservedPathJournal(storage,key,link.vaultId,link.deviceId);
      const worker=new ObservedPathWorker(journal,move=>move.type==="move"?recordObservedMove(this.syncOptions(),move.from,move.to):move.type==="delete"?recordObservedDelete(this.syncOptions(),move.path):"from" in move?recordObservedFolderChange(this.syncOptions(),{type:"folder-move",from:move.from,to:move.to}):recordObservedFolderChange(this.syncOptions(),{type:"folder-delete",path:move.path}),()=>{
        const generation=this.observedGeneration;
        return ()=>{check();if(generation!==this.observedGeneration)throw new Error("Observed paths changed during processing");};
      });
      const state=await worker.snapshot();check();
      if(state.overflowed)throw new Error("Observed path overflow requires manual recovery");
      this.observedMoves.unshift(...state.events.map(item=>item.event));this.observedWorker=worker;
    })();
    this.observedLoad=task.then(()=>{this.observedLoad=null;},error=>{this.observedLoad=null;this.observedStorageFailure();throw error;});
    return this.observedLoad;
  }

  private captureObservedPath(event:ObservedPathEvent):void{
    // A change racing acknowledgement must also re-dirty the marker, even if
    // the encrypted event is recorded, so the review cannot be silently lost.
    if(this.lockedReviewInProgress)this.captureLockedPath();
    const captured={...event},journalEvent={...captured};
    this.observedGeneration++;this.observedMoves.push(captured);this.observedSaving++;
    const task=this.observedWrites.then(async()=>{
      await this.loadObservedPaths();
      if(!this.observedWorker || !await this.observedWorker.record(journalEvent))throw new Error("Observed path journal overflow");
    });
    this.observedWrites=task.catch(async error=>{
      this.observedStorageFailure();
      // The event may not have reached the encrypted journal. Record a
      // path-free review marker so reopening cannot silently forget it.
      this.captureLockedPath();
      try{await this.lockedWrites;}catch{throw new Error("Observed path and recovery marker could not be saved");}
      throw error;
    }).finally(()=>{this.observedSaving--;});
    void this.observedWrites.then(()=>this.scheduleObservedMoves(),()=>undefined);
  }

  private scheduleObservedMoves(delay=250):void{
    if(!this.alive || !this.settingsReady || this.settingsFault || this.observedBlocked || this.lockedReviewRequired || this.moveTimer!==null || !this.observedMoves.length)return;
    this.moveTimer=window.setTimeout(()=>{
      this.moveTimer=null;
      if(!this.alive || !this.settingsReady || this.settingsFault || this.observedBlocked || this.lockedReviewRequired || !this.observedMoves.length)return;
      if(this.isSyncRunning || this.probeRunning){this.scheduleObservedMoves();return;}
      if(!this.layoutReady || !this.deviceLink || !this.keySession.isUnlocked)return;
      this.syncRunning=true;
      let deferred=false;
      const action=(async()=>{await this.loadObservedPaths();await this.observedWrites;if(!this.observedWorker)throw new Error("Observed path journal unavailable");return this.observedWorker.process();})();
      void action.then(result=>{
        if(result==="recorded" || result==="untracked")this.observedMoves.shift();
        if(result==="recorded"){this.statusMessage="Cambio de ruta en cola";this.renderStatus();}
        if(result==="deferred"){if(this.observedMoves[0])this.observedMoves[0].deferred=true;deferred=true;}
        if(result==="review"){
          this.observedBlocked=true;this.autoPaused=true;this.statusMessage="Cambio de ruta requiere revisión";this.renderStatus();
          new Notice("Jasync: un cambio de ruta guardado requiere revisión. Resuelve el problema y reinténtalo antes de sincronizar.",12000);
        }
      }).catch(()=>{
        this.observedBlocked=true;this.autoPaused=true;this.statusMessage="Cambio de ruta requiere revisión";this.renderStatus();
        new Notice("Jasync: no se pudo registrar un cambio de ruta de forma segura. Conserva los archivos y revisa las rutas.",12000);
      }).finally(()=>{this.syncRunning=false;this.scheduleObservedMoves(deferred?5000:250);this.scheduleAutoSync();});
    },delay);
  }

  scheduleAutoSync(delay=1500,resetPending=false):void{
    if(this.alive && this.layoutReady && this.keySession.isUnlocked && !this.observedFault)void this.loadObservedPaths().then(()=>this.scheduleObservedMoves(),()=>undefined);
    if(!this.alive || !this.settingsReady || !this.layoutReady || !this.autoSync || this.autoPaused || this.settingsFault || this.observedBlocked || this.lockedReviewRequired || !this.keySession.isUnlocked){this.stopNotifications();return;}
    if(document.visibilityState!=="visible"){
      this.stopNotifications();if(this.autoTimer!==null){window.clearTimeout(this.autoTimer);this.autoTimer=null;this.autoTimerGeneration++;}return;
    }
    if(navigator.onLine!==false)this.ensureNotifications();else this.stopNotifications();
    // Keep an existing timer, including the longer retry delay after outages.
    if(this.autoTimer!==null){
      if(!resetPending)return;
      window.clearTimeout(this.autoTimer);this.autoTimer=null;this.autoTimerGeneration++;
    }
    const generation=++this.autoTimerGeneration,timer=window.setTimeout(()=>{
      if(this.autoTimer!==timer || this.autoTimerGeneration!==generation)return;
      this.autoTimer=null;
      if(!this.alive || !this.settingsReady || !this.layoutReady || !this.autoSync || this.autoPaused || this.settingsFault || this.observedBlocked || this.lockedReviewRequired || !this.keySession.isUnlocked || document.visibilityState!=="visible")return;
      if(this.isSyncRunning || this.probeRunning){this.scheduleAutoSync();return;}
      void this.syncTestVault().catch((error:unknown)=>{
        if(retryableSyncError(error)){this.scheduleAutoSync(15000);return;}
        this.autoPaused=true;this.stopNotifications();this.renderStatus();new Notice(`Jasync: sincronización automática pausada. ${error instanceof OfflineStagingError?error.message:localScanReviewMessage(error)??"Revisa el conflicto o el error y ejecuta una sincronización manual."}`,12000);
      });
    },delay);
    this.autoTimer=timer;
  }

  onunload():void { this.alive=false;this.stopNotifications();if(this.autoTimer!==null)window.clearTimeout(this.autoTimer);if(this.moveTimer!==null)window.clearTimeout(this.moveTimer);this.observedWorker=null;this.observedMoves=[];this.localScanReview=null;this.keySession.lock(); }
}
