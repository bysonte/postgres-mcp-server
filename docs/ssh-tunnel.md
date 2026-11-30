# Túneles SSH nativos

`postgres-mcp-server` soporta túneles SSH bajo demanda configurados directamente en `.env` y ejecutados desde `dist/index.js`, sin archivos adicionales ni cambiar el comando en los clientes MCP.

Requiere el cliente `ssh` de OpenSSH en el sistema, autenticación por clave sin interacción (clave local, `~/.ssh/config` o `ssh-agent`) y la clave del servidor presente en `known_hosts` (`StrictHostKeyChecking=yes`).

## Configuración en `.env`

### 1. Perfil compartido por servidor (recomendado cuando hay varias DBs en el mismo VPS)

```dotenv
POSTGRES_SSH_SE7EN_HOST=72.60.61.147
POSTGRES_SSH_SE7EN_USER=root
# Opcionales:
# POSTGRES_SSH_SE7EN_PORT=22
# POSTGRES_SSH_SE7EN_IDENTITY_FILE=~/.ssh/id_ed25519
# POSTGRES_SSH_SE7EN_REMOTE_HOST=127.0.0.1
# POSTGRES_SSH_SE7EN_REMOTE_PORT=5432
# POSTGRES_SSH_SE7EN_LOCAL_PORT=15432

POSTGRES_DB_HOMERO_SE7EN_VILLAGE_URL=postgresql://USER:PASSWORD@127.0.0.1:5432/homero
POSTGRES_DB_HOMERO_SE7EN_VILLAGE_SSH=SE7EN

POSTGRES_DB_CARTEDOR_URL=postgresql://USER:PASSWORD@127.0.0.1:5432/cartedor
POSTGRES_DB_CARTEDOR_SSH=SE7EN
```

### 2. Configuración directa por base (u override sobre un perfil)

```dotenv
POSTGRES_DB_HOMERO_PAMELA_URL=postgresql://USER:PASSWORD@127.0.0.1:5432/homero
POSTGRES_DB_HOMERO_PAMELA_SSH_HOST=pamela
# Si `pamela` está definido en ~/.ssh/config con User e IdentityFile, no hace falta repetirlos.
```

## Verificación desde CLI

Antes de cerrar el puerto público `5432` en un servidor, probá el túnel sin iniciar el servidor MCP ni ejecutar SQL:

```powershell
# Verifica todos los túneles SSH declarados en .env
node dist/index.js --check-ssh

# Verifica un perfil o una base puntual
node dist/index.js --check-ssh=SE7EN
node dist/index.js --check-ssh=CARTEDOR
```

La prueba abre (o reutiliza) el túnel, envía un `SSLRequest` del protocolo PostgreSQL para confirmar que el motor responde del otro lado sin autenticarse, y libera su referencia sin cortar a otros clientes activos.

## Funcionamiento y aislamiento

- **Solo loopback (`127.0.0.1`):** nunca expone el puerto reenviado en la red local.
- **Puerto local dinámico por defecto:** si omitís `LOCAL_PORT`, el coordinador reserva automáticamente un puerto libre en `127.0.0.1` y reescribe en memoria el destino del `pg.Pool`, evitando choques con otros procesos locales (como DBeaver o `ssh-manager`).
- **Apertura perezosa por destino:** `initialize` y `list_databases` no abren SSH. Cada túnel se levanta recién cuando una herramienta consulta una base asociada a ese servidor; si un servidor falla, las demás bases siguen operativas.
- **Coordinador compartido multi-cliente:** varias instancias MCP abiertas en paralelo (Antigravity, OpenCode, Claude Code, Codex) comparten un único proceso `ssh` por servidor mediante Named Pipe / Unix socket, cerrándolo 1 segundo después de desconectarse el último cliente.
- **Recarga en caliente:** al editar `.env` y quitar o cambiar un perfil SSH, se drenan las conexiones previas y se libera el túnel anterior automáticamente.

## Cierre seguro del puerto 5432 en Docker Swarm

En nodos con Docker Swarm donde `postgres` publica `5432` en modo `ingress`, `ufw` o `INPUT` no interceptan el tráfico DNAT de Docker. Usá una tabla `nftables` en `prerouting` (`priority dstnat - 10`) filtrando la interfaz pública (ej. `eth0`) para bloquear acceso externo conservando `127.0.0.1:5432` y las redes internas de Swarm.
