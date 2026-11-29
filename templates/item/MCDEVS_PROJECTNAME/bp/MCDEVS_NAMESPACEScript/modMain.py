# -*- coding: utf-8 -*-
# MCDEVS_DISPLAYNAME 的 ModSDK 入口

import mod.server.extraServerApi as serverApi
from mod.common.mod import Mod


@Mod.Binding(name="MCDEVS_NAMESPACE", version="1.0.0")
class MCDEVS_NAMESPACE(object):
    def __init__(self):
        pass

    @Mod.InitServer()
    def InitServer(self):
        serverApi.RegisterSystem(
            "MCDEVS_NAMESPACE",
            "MCDEVS_NAMESPACEServerSystem",
            "MCDEVS_NAMESPACEScript.MCDEVS_NAMESPACEServerSystem.MCDEVS_NAMESPACEServerSystem"
        )

    @Mod.DestroyServer()
    def DestroyServer(self):
        pass
