# -*- coding: utf-8 -*-
# MCDEVS_DISPLAYNAME 的服务端系统

import mod.server.extraServerApi as serverApi

ServerSystem = serverApi.GetServerSystemCls()


class MCDEVS_NAMESPACEServerSystem(ServerSystem):
    def __init__(self, namespace, systemName):
        ServerSystem.__init__(self, namespace, systemName)
