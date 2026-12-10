import { App,Modal,Notice,PluginSettingTab,Setting } from "obsidian";
import type JasyncPlugin from "./main";
import { SyntheticProbeReview } from "./synthetic-probe-readiness";
import { TransportError } from "./transport";

/** Never include server response text, codes or credentials in a notice. */
export function pairingFailureMessage(error:unknown,fallback:string):string{
  if(!(error instanceof TransportError) || error.status!==429)return fallback;
  const wait=error.retryAfterSeconds?`Espera al menos ${error.retryAfterSeconds} segundos`:`Espera antes de reintentar`;
  return `El servidor limitó las solicitudes. ${wait} y conserva el intento pendiente.`;
}

/** Device linking, recovery and experimental synchronization settings. */
export class PairingSettings extends PluginSettingTab {
  private readonly plugin:JasyncPlugin;
  constructor(app:App,plugin:JasyncPlugin){super(app,plugin);this.plugin=plugin;}
  display():void {
    const {containerEl}=this;containerEl.empty();
    new Setting(containerEl).setName("Jasync experimental").setHeading();
    if(this.plugin.linkCorrupt){containerEl.createEl("p",{text:"La configuración está dañada o es incompatible. No se modificará automáticamente."});return;}
    if(this.plugin.settingsReviewRequired){
      const link=this.plugin.deviceLink;
      containerEl.createEl("p",{text:"Una escritura de configuración no se confirmó. La sincronización está pausada. Revisa los valores cargados y cualquier vinculación pendiente antes de confirmar. Si los datos no coinciden, recarga y vuelve a revisar; no borres las credenciales."});
      containerEl.createEl("p",{text:link?`Servidor: ${link.serverUrl}. Bóveda: ${link.vaultId}. Dispositivo: ${link.deviceId}. Sincronización automática: ${this.plugin.autoSync?"activada":"desactivada"}. Adjuntos: ${this.plugin.attachmentsEnabled?"activados":"desactivados"}.`:"No hay dispositivo vinculado en la configuración cargada."});
      try{const pending=this.plugin.pendingPairing();if(pending)containerEl.createEl("p",{text:`Hay una vinculación pendiente para ${pending.serverUrl}, dispositivo ${pending.deviceId}; se conservará para revisión.`});}catch{containerEl.createEl("p",{text:"No se pudo leer la vinculación pendiente; conserva el almacén de secretos y revisa su estado."});return;}
      new Setting(containerEl).addButton(button=>button.setButtonText("Confirmar revisión de configuración").onClick(()=>{
        button.setDisabled(true);void this.plugin.confirmSettingsReview().then(()=>{new Notice("Jasync: revisión confirmada; la sincronización permanece pausada.",10000);this.display();})
          .catch(()=>{new Notice("Jasync: no se pudo confirmar la revisión. Conserva la configuración y los diarios; recarga y revisa el almacenamiento.",15000);button.setDisabled(false);});
      }));return;
    }
    let pending:ReturnType<JasyncPlugin["pendingPairing"]>;
    try{pending=this.plugin.pendingPairing();}catch{containerEl.createEl("p",{text:"No se pudo leer la vinculación pendiente. Revisa el almacén de secretos antes de continuar."});return;}
    if(pending){
      new Setting(containerEl).setName("Vinculación pendiente").setDesc(`Servidor: ${pending.serverUrl}. Bóveda: ${pending.vaultId??"por confirmar"}.${pending.expectedVaultId?` Destino esperado: ${pending.expectedVaultId}.`:" Intento anterior sin destino fijado; verifica la bóveda antes de finalizar."} Dispositivo: ${pending.deviceId}.${pending.cancelPending?" Hay una cancelación pendiente.":""}`).addButton(button=>button.setButtonText(pending.cancelPending?"Intentar recuperar vínculo":pending.vaultId===null?"Reintentar vinculación":"Finalizar vinculación").onClick(()=>{
        button.setDisabled(true);
        void this.plugin.recoverPendingPairing(pending!).then(done=>{new Notice(done?"Jasync: vinculación recuperada.":"Jasync: revisa el destino y finaliza la vinculación.");this.display();})
        .catch((error:unknown)=>{new Notice(`Jasync: ${pairingFailureMessage(error,"No se pudo completar la vinculación pendiente. Verifica el destino y la versión del servidor; conserva el almacén de secretos y el intento para revisión.")}`,12000);button.setDisabled(false);});
      }));
      if(pending.vaultId===null){
        new Setting(containerEl).setName("Cancelar intento").setDesc("La invitación quedará inutilizada si el servidor confirma la cancelación. Si ya se creó el dispositivo, conserva la vinculación pendiente.").addButton(button=>button.setButtonText(pending!.cancelPending?"Reintentar cancelación":"Cancelar vinculación").onClick(()=>{
          const confirm=new Modal(this.app);confirm.titleEl.setText("Cancelar vinculación pendiente");
          confirm.contentEl.createEl("p",{text:"Jasync solicitará al servidor cancelar esta invitación. Si el resultado es incierto, conservará los datos para reintentar."});
          new Setting(confirm.contentEl).addButton(action=>action.setButtonText("Confirmar cancelación").setCta().onClick(()=>{
            action.setDisabled(true);
            void this.plugin.cancelPendingPairing(pending!).then(()=>{confirm.close();new Notice("Jasync: vinculación cancelada.");this.display();})
              .catch((error:unknown)=>{confirm.close();new Notice(`Jasync: ${pairingFailureMessage(error,"No se confirmó la cancelación. Conserva el registro pendiente; puedes reintentar o intentar recuperar el vínculo.")}`,12000);this.display();});
          }));confirm.open();
        }));
      }
      if(!this.plugin.deviceLink)return;
    }
    if(this.plugin.deviceLink){
      containerEl.createEl("p",{text:`Dispositivo vinculado a la bóveda ${this.plugin.deviceLink.vaultId}. Hay sincronización experimental manual y automática para bóvedas de prueba.`});
      this.recoveryControls();return;
    }
    containerEl.createEl("p",{text:"Solo para pruebas sintéticas. La vinculación no activa la sincronización ni configura la clave de cifrado."});
    let server="",code="",expectedVault="";
    new Setting(containerEl).setName("URL del servidor").setDesc("HTTPS obligatorio fuera de pruebas locales.").addText(text=>text.setPlaceholder("https://servidor.example").onChange(value=>{server=value.trim();}));
    new Setting(containerEl).setName("Código de vinculación").setDesc("Un solo uso; no es la clave de recuperación.").addText(text=>{text.inputEl.type="password";text.inputEl.autocomplete="off";text.onChange(value=>{code=value.trim();});});
    new Setting(containerEl).setName("Identificador de la bóveda").setDesc("Confirma el UUID con el administrador por un canal confiable antes de vincular.").addText(text=>text.onChange(value=>{expectedVault=value.trim();}));
    containerEl.createEl("p",{text:"Para pruebas locales se admite una URL HTTP de loopback; para cualquier servidor remoto se requiere HTTPS."});
    new Setting(containerEl).addButton(button=>button.setButtonText("Vincular dispositivo de prueba").onClick(()=>{
      button.setDisabled(true);
      void this.plugin.linkDevice(server,code,server.startsWith("http://"),expectedVault).then(()=>{code="";new Notice("Jasync: revisa el destino y finaliza la vinculación.");this.display();})
        .catch((error:unknown)=>{new Notice(`Jasync: ${pairingFailureMessage(error,"No se pudo completar la vinculación. Verifica el identificador, la versión del servidor, la conexión, el certificado y el origen permitido; revisa la vinculación pendiente y conserva el almacén de secretos.")}`,15000);this.display();});
    }));
  }

  private recoveryControls():void {
    const container=this.containerEl, session=this.plugin.keySession, link=this.plugin.deviceLink;
    if(!link)return;
    new Setting(container).setName("Clave de recuperación experimental").setHeading();
    container.createEl("p",{text:"La clave desbloqueada solo permanece en memoria. No utilices datos reales."});
    if(session.isUnlocked){
      container.createEl("p",{text:"Clave desbloqueada en esta sesión."});
      new Setting(container).setName("Adjuntos experimentales").setDesc("Incluye imágenes, PDF y archivos de Bases (.base) dentro de los límites admitidos; actívalos en cada dispositivo que deba recibirlos. Solo bóvedas de prueba y dispositivos actualizados. Los reemplazos remotos se detienen para revisión. Desactivar puede impedir procesar revisiones ya enviadas.").addButton(button=>button.setButtonText(this.plugin.attachmentsEnabled?"Desactivar":"Activar").onClick(()=>{
        void this.plugin.setAttachmentsEnabled(!this.plugin.attachmentsEnabled).then(()=>this.display()).catch(()=>new Notice("Jasync: no se confirmó la configuración. La escritura pudo completarse. Desconecta la red antes de recargar y revisa las opciones; la sincronización automática podría reanudarse.",15000));
      }));
      new Setting(container).setName("Sincronización automática de prueba").setDesc(this.plugin.autoPaused?"Pausada por un error. Consulta la barra de estado para identificar el problema; si indica un cambio de ruta remoto, usa «Revisar movimiento o borrado remoto». Conserva las versiones y ejecuta un ciclo manual después de revisarlas.":"Sincroniza mientras Obsidian está activo. Los movimientos, borrados y reemplazos binarios remotos requieren revisión manual; los adjuntos se activan aparte.").addButton(button=>button.setButtonText(this.plugin.autoSync?"Desactivar":"Activar").onClick(()=>{
        if(this.plugin.autoSync){void this.plugin.setAutoSync(false).then(()=>this.display()).catch(()=>new Notice("Jasync: no se confirmó la configuración. La escritura pudo completarse. Desconecta la red antes de recargar y revisa las opciones; la sincronización automática podría reanudarse.",15000));return;}
        const confirm=new Modal(this.app);confirm.titleEl.setText("Activar sincronización automática de prueba");
        confirm.contentEl.createEl("p",{text:this.plugin.attachmentsEnabled?"Las notas y los adjuntos nuevos o modificados se enviarán automáticamente al servidor vinculado. Los cambios remotos se aplicarán o quedarán para revisión. Usa solo una bóveda de prueba.":"Las notas Markdown nuevas o modificadas se enviarán automáticamente al servidor vinculado y se aplicarán cambios remotos. Los adjuntos están desactivados. Usa solo una bóveda de prueba."});
        new Setting(confirm.contentEl).addButton(b=>b.setButtonText("Activar").setCta().onClick(()=>{confirm.close();void this.plugin.setAutoSync(true).then(()=>this.display()).catch(()=>new Notice("Jasync: no se confirmó la configuración. La escritura pudo completarse. Desconecta la red antes de recargar y revisa las opciones; la sincronización automática podría reanudarse.",15000));})).addButton(b=>b.setButtonText("Cancelar").onClick(()=>confirm.close()));confirm.open();
      }));
      new Setting(container).setName("Prueba de intercambio sintético").setDesc("Crea una nota de prueba; nunca modifica otras rutas.").addButton(button=>button.setButtonText("Ejecutar prueba").onClick(()=>{
        button.setDisabled(true);
        void this.plugin.syntheticProbe().then(path=>{new Notice(`Jasync: nota sintética recuperada: ${path}`,10000);button.setDisabled(false);})
          .catch((error:unknown)=>{const message=error instanceof SyntheticProbeReview?(error.reason==="history"?"La bóveda ya tiene revisiones previas. Usa la sincronización normal de prueba; no se creó una nueva nota sintética.":"Hay una prueba sintética anterior pendiente. Se conserva su estado para revisión; usa la sincronización normal de prueba."):"No se pudo completar la prueba sintética; los datos pendientes se conservan para revisión.";new Notice(`Jasync: ${message}`,12000);button.setDisabled(false);});
      }));
      new Setting(container).addButton(button=>button.setButtonText("Bloquear clave").onClick(()=>{try{this.plugin.lockKeySession();this.display();}catch{new Notice("Jasync: espera a que terminen los cambios de ruta o revisa el almacenamiento.",10000);}}));
      return;
    }
    const pending=session.pendingCode;
    if(pending){
      container.createEl("p",{text:"Guarda este código fuera de la bóveda. Si se pierde, no se podrá recuperar la clave. Confírmalo antes de publicar el sobre cifrado."});
      new Setting(container).setName("Código de recuperación").addText(text=>{text.setValue(pending);text.inputEl.readOnly=true;});
      let confirmation="";
      new Setting(container).setName("Confirmar código").addText(text=>{text.inputEl.type="password";text.inputEl.autocomplete="off";text.onChange(value=>{confirmation=value.trim();});});
      new Setting(container).addButton(button=>button.setButtonText("Confirmar y guardar sobre").onClick(()=>{
        button.setDisabled(true);
      void (async()=>session.publish(confirmation,this.plugin.recoveryTransport()))().then(()=>{confirmation="";new Notice("Jasync: clave de prueba desbloqueada.");this.plugin.renderStatus();this.plugin.scheduleAutoSync();this.display();})
          .catch(()=>{new Notice("Jasync: no se pudo confirmar el sobre. El servidor pudo haberlo guardado; conserva el código y reintenta o desbloquea con él. Si la bóveda ya tiene historial, conserva también la clave original y solicita revisión antes de crear otra.",15000);button.setDisabled(false);});
      })).addButton(button=>button.setButtonText("Cancelar preparación").onClick(()=>{
        if(session.isBusy){new Notice("Jasync: espera a que termine la publicación antes de cancelar.",10000);return;}
        if(!session.pendingMayBePublished){session.lock();this.display();return;}
        const warning=new Modal(this.app);warning.titleEl.setText("Conservar código de recuperación");
        warning.contentEl.createEl("p",{text:"El servidor pudo guardar el sobre aunque la confirmación fallara. Conserva el código fuera de la bóveda: si lo descartas y el sobre quedó guardado, podrías perder el acceso a la clave."});
        new Setting(warning.contentEl).addButton(confirm=>confirm.setButtonText("Conservo el código").onClick(()=>{
          if(session.isBusy){new Notice("Jasync: espera a que termine la publicación antes de cancelar.",10000);return;}
          session.lock();warning.close();this.display();
        })).addButton(close=>close.setButtonText("Volver").onClick(()=>warning.close()));warning.open();
      }));
      return;
    }
    const progress=container.createEl("p",{text:""});
    new Setting(container).setName("Crear clave de prueba").setDesc("Solo para una bóveda del servidor que aún no tenga sobre de recuperación.").addButton(button=>button.setButtonText("Preparar").onClick(()=>{
      button.setDisabled(true);
      progress.setText("Preparando clave…");
      void session.prepare(link.vaultId,percent=>progress.setText(`Derivando clave: ${percent} %`)).then(()=>this.display()).catch(()=>{progress.setText("");new Notice("Jasync: no se pudo preparar la clave de prueba.");button.setDisabled(false);});
    }));
    let code="";
    new Setting(container).setName("Código de recuperación existente").addText(text=>{text.inputEl.type="password";text.inputEl.autocomplete="off";text.onChange(value=>{code=value.trim();});});
    new Setting(container).addButton(button=>button.setButtonText("Desbloquear clave de prueba").onClick(()=>{
      button.setDisabled(true);
      progress.setText("Consultando servidor…");
        void (async()=>session.unlock(code,link.vaultId,this.plugin.recoveryTransport(),percent=>progress.setText(`Derivando clave: ${percent} %`)))().then(()=>{code="";new Notice("Jasync: clave de prueba desbloqueada.");this.plugin.renderStatus();this.plugin.scheduleAutoSync();this.display();})
        .catch(()=>{progress.setText("");new Notice("Jasync: no se pudo desbloquear. Comprueba el servidor y el código de recuperación.",10000);button.setDisabled(false);});
    }));
  }
}
